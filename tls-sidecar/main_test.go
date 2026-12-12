package main

import (
	"context"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Exercise handleProxy over real sockets: ResponseRecorder cannot detect a
// handler returning normally and completing a truncated chunked response.
func TestProxyBodyCompletion(t *testing.T) {
	for _, h2 := range []bool{false, true} {
		for _, contentType := range []string{"text/event-stream", "application/json"} {
			for _, knownLength := range []bool{false, true} {
				for _, abort := range []bool{false, true} {
					name := fmt.Sprintf("h2=%v/type=%s/length=%v/abort=%v", h2, contentType, knownLength, abort)
					t.Run(name, func(t *testing.T) {
						prefix := `{"error":{"type":"synthetic_failure"}}`
						if contentType == "text/event-stream" {
							prefix = "event: error\ndata: " + prefix + "\n\n"
						}
						release := make(chan struct{})
						upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
							w.Header().Set("Content-Type", contentType)
							if knownLength {
								length := len(prefix)
								if abort {
									length++ // A declared body that is one byte short.
								}
								w.Header().Set("Content-Length", fmt.Sprint(length))
							}
							io.WriteString(w, prefix)
							w.(http.Flusher).Flush()
							select {
							case <-release:
							case <-r.Context().Done():
								return
							}
							if abort {
								panic(http.ErrAbortHandler)
							}
						}))
						upstream.EnableHTTP2 = h2
						upstream.StartTLS()
						defer upstream.Close()
						trustProxyTestCertificate(t, upstream)
						defer getOrCreateRT("").CloseIdleConnections()
						downstream := httptest.NewServer(http.HandlerFunc(handleProxy))
						defer downstream.Close()
						client := downstream.Client()
						client.Timeout = 5 * time.Second
						req, _ := http.NewRequest("GET", downstream.URL, nil)
						req.Header.Set(headerTarget, upstream.URL)
						resp, err := client.Do(req)
						if err != nil {
							t.Fatal(err)
						}
						defer resp.Body.Close()
						data := make([]byte, len(prefix))
						_, prefixErr := io.ReadFull(resp.Body, data)
						close(release) // Fail only after the downstream consumed the prefix.
						if prefixErr != nil || string(data) != prefix {
							t.Fatalf("flushed prefix=%q, error=%v", data, prefixErr)
						}
						if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != contentType {
							t.Fatalf("response headers changed: status=%d type=%s", resp.StatusCode, resp.Header.Get("Content-Type"))
						}
						tail, readErr := io.ReadAll(resp.Body)
						t.Logf("upstream_h2=%v known_length=%v aborted=%v downstream_read_error=%v extra_bytes=%d", h2, knownLength, abort, readErr, len(tail))
						if len(tail) != 0 {
							t.Fatalf("proxy appended an error body: %q", tail)
						}
						if abort && readErr == nil {
							t.Fatal("upstream reset was incorrectly reported as a complete downstream response")
						}
						if !abort && readErr != nil {
							t.Fatalf("normal EOF was aborted: %v", readErr)
						}
					})
				}
			}
		}
	}
}

func trustProxyTestCertificate(t *testing.T, upstream *httptest.Server) {
	t.Helper()
	ca := filepath.Join(t.TempDir(), "mock-ca.pem")
	if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: upstream.Certificate().Raw}), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SSL_CERT_FILE", ca)
}

func TestProxyClientCancellation(t *testing.T) {
	for _, h2 := range []bool{false, true} {
		t.Run(fmt.Sprintf("h2=%v", h2), func(t *testing.T) {
			canceled := make(chan struct{})
			upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "text/event-stream")
				io.WriteString(w, "data: synthetic\n\n")
				w.(http.Flusher).Flush()
				<-r.Context().Done()
				close(canceled)
			}))
			upstream.EnableHTTP2 = h2
			upstream.StartTLS()
			defer upstream.Close()
			trustProxyTestCertificate(t, upstream)
			defer getOrCreateRT("").CloseIdleConnections()
			downstream := httptest.NewServer(http.HandlerFunc(handleProxy))
			defer downstream.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			req, _ := http.NewRequestWithContext(ctx, "GET", downstream.URL, nil)
			req.Header.Set(headerTarget, upstream.URL)
			resp, err := downstream.Client().Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			prefix := make([]byte, len("data: synthetic\n\n"))
			if _, err := io.ReadFull(resp.Body, prefix); err != nil {
				t.Fatal(err)
			}
			cancel()
			select {
			case <-canceled:
			case <-time.After(3 * time.Second):
				t.Fatal("downstream cancellation did not reach upstream")
			}
		})
	}
}

func TestProxyNodeHTTPCompletion(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("optional Node HTTP client is unavailable")
	}
	for _, abort := range []bool{false, true} {
		t.Run(fmt.Sprintf("abort=%v", abort), func(t *testing.T) {
			release := make(chan struct{})
			control := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				close(release)
				w.WriteHeader(http.StatusNoContent)
			}))
			defer control.Close()
			upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "text/event-stream")
				io.WriteString(w, "event: error\ndata: {\"error\":{\"type\":\"synthetic_failure\"}}\n\n")
				w.(http.Flusher).Flush()
				select {
				case <-release:
				case <-r.Context().Done():
					return
				}
				if abort {
					panic(http.ErrAbortHandler)
				}
			}))
			defer upstream.Close()
			trustProxyTestCertificate(t, upstream)
			defer getOrCreateRT("").CloseIdleConnections()
			downstream := httptest.NewServer(http.HandlerFunc(handleProxy))
			defer downstream.Close()
			const script = `
const http = require('node:http');
const [url, target, control, expectAbort] = process.argv.slice(1);
const deadline = setTimeout(() => { console.error('timeout'); process.exit(2); }, 5000);
http.get(url, {headers: {'X-Target-Url': target}}, res => {
  let released = false, bytes = 0;
  res.on('data', chunk => {
    bytes += chunk.length;
    if (!released) {
      released = true;
      http.get(control, r => r.resume()).on('error', e => { throw e; });
    }
  });
  res.on('error', () => {});
  res.on('close', () => {
    clearTimeout(deadline);
    console.log(JSON.stringify({complete: res.complete, aborted: res.aborted, bytes}));
    process.exit(bytes > 0 && res.complete === (expectAbort !== 'true') && res.aborted === (expectAbort === 'true') ? 0 : 1);
  });
}).on('error', e => { console.error(e.code); process.exit(3); });
`
			ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
			defer cancel()
			output, err := exec.CommandContext(ctx, "node", "-e", script, downstream.URL, upstream.URL, control.URL, fmt.Sprint(abort)).CombinedOutput()
			t.Logf("Node HTTP: %s", output)
			if err != nil {
				t.Fatalf("Node completion assertion: %v", err)
			}
		})
	}
}

func TestLocalTLSProtocolsStreamingAndCertificateValidation(t *testing.T) {
	for _, h2 := range []bool{false, true} {
		name := "http1"
		if h2 {
			name = "http2"
		}
		t.Run(name, func(t *testing.T) {
			upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "text/event-stream")
				w.Header().Set("X-Mock-Header", r.Header.Get("X-Mock-Header"))
				io.WriteString(w, "data: first\n\n")
				w.(http.Flusher).Flush()
				io.WriteString(w, "data: [DONE]\n\n")
			}))
			upstream.EnableHTTP2 = h2
			upstream.StartTLS()
			defer upstream.Close()
			ca := filepath.Join(t.TempDir(), "mock-ca.pem")
			if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: upstream.Certificate().Raw}), 0600); err != nil {
				t.Fatal(err)
			}
			t.Setenv("SSL_CERT_FILE", ca)

			rt := newUTLSRoundTripper("")
			defer rt.CloseIdleConnections()
			req, _ := http.NewRequest("GET", upstream.URL, nil)
			req.Header.Set("X-Mock-Header", "synthetic")
			resp, err := rt.RoundTrip(req)
			if err != nil {
				t.Fatal(err)
			}
			data, err := io.ReadAll(resp.Body)
			resp.Body.Close()
			if err != nil || !strings.Contains(string(data), "data: [DONE]") {
				t.Fatalf("stream failed: %v", err)
			}
			if resp.Header.Get("X-Mock-Header") != "synthetic" {
				t.Fatal("request headers were lost")
			}
			want := 1
			if h2 {
				want = 2
			}
			if resp.ProtoMajor != want {
				t.Fatalf("protocol=%d, want=%d", resp.ProtoMajor, want)
			}

			// Same trusted certificate, but a hostname outside its SAN: must fail.
			_, port, _ := net.SplitHostPort(upstream.Listener.Addr().String())
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			conn, err := dialUTLS(ctx, "tcp", net.JoinHostPort("localhost", port), "")
			if conn != nil {
				conn.Close()
			}
			if err == nil {
				t.Fatal("hostname verification was bypassed")
			}
		})
	}
}

func TestMissingTargetIsRejected(t *testing.T) {
	response := httptest.NewRecorder()
	handleProxy(response, httptest.NewRequest("POST", "/", strings.NewReader("synthetic")))
	if response.Code != http.StatusBadRequest {
		t.Fatalf("status=%d", response.Code)
	}
}

func TestHTTPConnectProxyTunnel(t *testing.T) {
	target, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer target.Close()
	go func() {
		c, e := target.Accept()
		if e == nil {
			defer c.Close()
			io.Copy(c, c)
		}
	}()
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "CONNECT" {
			t.Errorf("method=%s", r.Method)
			return
		}
		destination, e := net.DialTimeout("tcp", r.Host, time.Second)
		if e != nil {
			t.Error(e)
			return
		}
		client, _, e := w.(http.Hijacker).Hijack()
		if e != nil {
			t.Error(e)
			destination.Close()
			return
		}
		defer client.Close()
		defer destination.Close()
		io.WriteString(client, "HTTP/1.1 200 Connection Established\r\n\r\n")
		go io.Copy(destination, client)
		io.Copy(client, destination)
	}))
	defer proxy.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	conn, err := dialViaProxy(ctx, "tcp", target.Addr().String(), proxy.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(3 * time.Second))
	io.WriteString(conn, "ping")
	data := make([]byte, 4)
	if _, err := io.ReadFull(conn, data); err != nil || string(data) != "ping" {
		t.Fatalf("tunnel: %q %v", data, err)
	}
}
