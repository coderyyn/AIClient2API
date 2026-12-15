package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestQualityNativeEndToEnd(t *testing.T) {
	if os.Getenv("QUALITY_E2E_CHILD") != "1" {
		if _, err := exec.LookPath("node"); err != nil {
			t.Skip("Node is required for native service integration")
		}
		binary := filepath.Join(t.TempDir(), "tls-sidecar")
		if out, err := exec.Command("go", "build", "-mod=readonly", "-o", binary, ".").CombinedOutput(); err != nil {
			t.Fatalf("build quality executable: %v %s", err, out)
		}
		t.Setenv("QUALITY_E2E_BINARY", binary)
		for _, h2 := range []string{"false", "true"} {
			t.Run("h2="+h2, func(t *testing.T) {
				command := exec.Command(os.Args[0], "-test.run", "^TestQualityNativeEndToEnd$", "-test.v")
				command.Env = append(os.Environ(), "QUALITY_E2E_CHILD=1", "QUALITY_E2E_H2="+h2)
				output, err := command.CombinedOutput()
				if err != nil {
					t.Fatalf("isolated integration failed: %v\n%s", err, output)
				}
				t.Log(string(output))
			})
		}
		return
	}
	// Fresh child process means this synthetic CA is loaded before Go caches
	// system roots. DNS is never used: CONNECT maps only to this owned server.
	privateKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{SerialNumber: big.NewInt(1234567), Subject: pkix.Name{CommonName: "synthetic-only"},
		DNSNames: []string{"chatgpt.com"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		KeyUsage:    x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment | x509.KeyUsageCertSign,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}, IsCA: true, BasicConstraintsValid: true}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &privateKey.PublicKey, privateKey)
	if err != nil {
		t.Fatal(err)
	}
	cert := tls.Certificate{Certificate: [][]byte{der}, PrivateKey: privateKey}
	ca := filepath.Join(t.TempDir(), "synthetic-ca.pem")
	if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SSL_CERT_FILE", ca)
	var sends, connects atomic.Int32
	upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sends.Add(1)
		var body struct {
			Model string `json:"model"`
			Input []struct {
				Content []struct {
					Text string `json:"text"`
				} `json:"content"`
			} `json:"input"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Model != "gpt-6-sol" || r.Header.Get("Chatgpt-Account-Id") != "synthetic-e2e-account-id" {
			t.Error("wrong diagnostic identity/model")
			w.WriteHeader(400)
			return
		}
		if len(body.Input) != 1 || len(body.Input[0].Content) != 1 {
			w.WriteHeader(400)
			return
		}
		match := regexp.MustCompile(`请为 (\d+) 个位置`).FindStringSubmatch(body.Input[0].Content[0].Text)
		if len(match) != 2 {
			w.WriteHeader(400)
			return
		}
		count, _ := strconv.Atoi(match[1])
		numbers := make([]string, count)
		for i := range numbers {
			numbers[i] = strconv.Itoa(i%355 + 1)
		}
		text := strings.Join(numbers, " ")
		event := map[string]any{"type": "response.completed", "response": map[string]any{"model": "gpt-6-sol", "status": "completed",
			"output": []any{map[string]any{"type": "message", "role": "assistant", "status": "completed", "content": []any{map[string]any{"type": "output_text", "text": text}}}},
			"usage":  map[string]any{"output_tokens": 400}}}
		payload, _ := json.Marshal(event)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "event: response.completed\ndata: %s\n\n", payload)
	}))
	upstream.TLS = &tls.Config{Certificates: []tls.Certificate{cert}}
	upstream.EnableHTTP2 = os.Getenv("QUALITY_E2E_H2") == "true"
	upstream.StartTLS()
	defer upstream.Close()
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "CONNECT" || r.Host != "chatgpt.com:443" {
			t.Error("unpinned CONNECT")
			w.WriteHeader(403)
			return
		}
		connects.Add(1)
		target, err := net.Dial("tcp", upstream.Listener.Addr().String())
		if err != nil {
			w.WriteHeader(502)
			return
		}
		client, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			target.Close()
			return
		}
		defer client.Close()
		defer target.Close()
		io.WriteString(client, "HTTP/1.1 200 Connection Established\r\n\r\n")
		go io.Copy(target, client)
		io.Copy(client, target)
	}))
	defer proxy.Close()
	sidecar := httptest.NewServer(http.HandlerFunc(handleQualityProxy))
	defer sidecar.Close()
	fixture := os.Getenv("QUALITY_E2E_NODE_FIXTURE")
	if fixture == "" {
		fixture = "../tests/fixtures/native-quality-e2e.mjs"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	for _, private := range []bool{false, true} {
		args := []string{fixture, sidecar.URL, proxy.URL}
		if private {
			args = append(args, os.Getenv("QUALITY_E2E_BINARY"))
		}
		sends.Store(0)
		connects.Store(0)
		output, err := exec.CommandContext(ctx, "node", args...).CombinedOutput()
		if err != nil {
			t.Fatalf("native monitor failed (private=%t): %v\n%s", private, err, output)
		}
		if !strings.Contains(string(output), `"e2e":"complete"`) || sends.Load() != 3 || connects.Load() != 3 {
			t.Fatalf("wrong send budget: upstream=%d CONNECT=%d\n%s", sends.Load(), connects.Load(), output)
		}
		t.Logf("native round private=%t: upstream=%d CONNECT=%d", private, sends.Load(), connects.Load())
	}
}

func qualityTestProxy(t *testing.T, count *atomic.Int32) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "CONNECT" {
			t.Error("expected CONNECT")
			w.WriteHeader(400)
			return
		}
		count.Add(1)
		upstream, err := net.DialTimeout("tcp", r.Host, time.Second)
		if err != nil {
			w.WriteHeader(502)
			return
		}
		client, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			upstream.Close()
			t.Error(err)
			return
		}
		defer upstream.Close()
		defer client.Close()
		io.WriteString(client, "HTTP/1.1 200 Connection Established\r\n\r\n")
		go io.Copy(upstream, client)
		io.Copy(client, upstream)
	}))
	t.Cleanup(server.Close)
	return server
}

func TestQualityOnePhysicalSend(t *testing.T) {
	for _, h2 := range []bool{false, true} {
		for _, failure := range []bool{false, true} {
			t.Run(fmt.Sprintf("h2=%v/failure=%v", h2, failure), func(t *testing.T) {
				var sent, connects atomic.Int32
				upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					sent.Add(1)
					io.ReadAll(r.Body)
					if failure {
						panic(http.ErrAbortHandler)
					}
					w.Header().Set("Location", "/would-replay")
					w.WriteHeader(307)
					io.WriteString(w, "synthetic-only")
				}))
				upstream.EnableHTTP2 = h2
				upstream.StartTLS()
				defer upstream.Close()
				trustProxyTestCertificate(t, upstream)
				proxy := qualityTestProxy(t, &connects)
				req, _ := http.NewRequest("POST", upstream.URL, strings.NewReader("synthetic-challenge"))
				ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
				defer cancel()
				response, err := qualityRoundTripOnce(req.WithContext(ctx), proxy.URL)
				if failure && err == nil {
					response.Body.Close()
					t.Fatal("failed stream accepted")
				}
				if !failure {
					if err != nil {
						t.Fatal(err)
					}
					data, readErr := io.ReadAll(response.Body)
					response.Body.Close()
					if readErr != nil || string(data) != "synthetic-only" || response.StatusCode != 307 {
						t.Fatalf("response changed: %v", readErr)
					}
				}
				if sent.Load() != 1 || connects.Load() != 1 {
					t.Fatalf("send=%d CONNECT=%d", sent.Load(), connects.Load())
				}
			})
		}
	}
}

func TestQualityProxyNeverFallsBack(t *testing.T) {
	var sent atomic.Int32
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { sent.Add(1) }))
	defer upstream.Close()
	trustProxyTestCertificate(t, upstream)
	for _, status := range []int{407, 502} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			var connects atomic.Int32
			proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				connects.Add(1)
				w.WriteHeader(status)
				io.WriteString(w, "200 appears in a rejected body")
			}))
			defer proxy.Close()
			req, _ := http.NewRequest("POST", upstream.URL, strings.NewReader("synthetic"))
			_, err := qualityRoundTripOnce(req, proxy.URL)
			if err == nil || sent.Load() != 0 || connects.Load() != 1 {
				t.Fatal("proxy denial bypassed")
			}
		})
	}
}

func TestQualityHTTPSProxyAndFreshH2(t *testing.T) {
	var connects atomic.Int32
	upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "synthetic") }))
	upstream.EnableHTTP2 = true
	upstream.StartTLS()
	defer upstream.Close()
	trustProxyTestCertificate(t, upstream)
	plainProxy := qualityTestProxy(t, &connects)
	secureProxy := httptest.NewTLSServer(plainProxy.Config.Handler)
	defer secureProxy.Close()
	for i := 0; i < 2; i++ {
		request, _ := http.NewRequest("POST", upstream.URL, strings.NewReader("synthetic"))
		response, err := qualityRoundTripOnce(request, secureProxy.URL)
		if err != nil {
			t.Fatal(err)
		}
		io.ReadAll(response.Body)
		response.Body.Close()
	}
	if connects.Load() != 2 {
		t.Fatalf("expected fresh verified HTTPS tunnels: %d", connects.Load())
	}
	rtCacheMu.Lock()
	_, cached := rtCache[secureProxy.URL]
	rtCacheMu.Unlock()
	if cached {
		t.Fatal("diagnostic populated shared H2 cache")
	}
}

func TestQualityCancellationAndFreshConnection(t *testing.T) {
	for _, h2 := range []bool{false, true} {
		t.Run(fmt.Sprint(h2), func(t *testing.T) {
			var connects atomic.Int32
			canceled := make(chan struct{})
			upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				io.WriteString(w, "synthetic")
				w.(http.Flusher).Flush()
				<-r.Context().Done()
				close(canceled)
			}))
			upstream.EnableHTTP2 = h2
			upstream.StartTLS()
			defer upstream.Close()
			trustProxyTestCertificate(t, upstream)
			proxy := qualityTestProxy(t, &connects)
			ctx, cancel := context.WithCancel(context.Background())
			req, _ := http.NewRequestWithContext(ctx, "POST", upstream.URL, strings.NewReader("synthetic"))
			response, err := qualityRoundTripOnce(req, proxy.URL)
			if err != nil {
				cancel()
				t.Fatal(err)
			}
			buf := make([]byte, 9)
			io.ReadFull(response.Body, buf)
			cancel()
			response.Body.Close()
			select {
			case <-canceled:
			case <-time.After(2 * time.Second):
				t.Fatal("upstream not cancelled")
			}
			if connects.Load() != 1 {
				t.Fatal("connection replayed")
			}
		})
	}
}

func TestQualityInternalEndpointCannotBeClientSelected(t *testing.T) {
	for _, target := range []string{"https://example.invalid/backend-api/codex/responses", "http://chatgpt.com/backend-api/codex/responses", "https://chatgpt.com/backend-api/codex/responses?replay=1"} {
		req := httptest.NewRequest("POST", "/internal/native-quality", strings.NewReader("synthetic"))
		req.RemoteAddr = "127.0.0.1:12345"
		req.Header.Set(headerTarget, target)
		req.Header.Set(headerProxy, "http://127.0.0.1:9")
		response := httptest.NewRecorder()
		handleQualityProxy(response, req)
		if response.Code != 403 {
			t.Fatal("unpinned target accepted")
		}
	}
	req := httptest.NewRequest("POST", "/internal/native-quality", strings.NewReader("synthetic"))
	req.RemoteAddr = "192.0.2.1:12345"
	req.Header.Set(headerTarget, "https://chatgpt.com/backend-api/codex/responses")
	req.Header.Set(headerProxy, "http://127.0.0.1:9")
	response := httptest.NewRecorder()
	handleQualityProxy(response, req)
	if response.Code != 403 {
		t.Fatal("non-loopback accepted")
	}
}

func TestBusinessCannotForwardQualityHeaders(t *testing.T) {
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for name := range r.Header {
			if strings.HasPrefix(strings.ToLower(name), "x-aiclient-quality-") {
				t.Error("internal signal leaked")
			}
		}
		io.WriteString(w, "synthetic")
	}))
	defer upstream.Close()
	trustProxyTestCertificate(t, upstream)
	request := httptest.NewRequest("POST", "/", strings.NewReader("synthetic"))
	request.Header.Set(headerTarget, upstream.URL)
	request.Header.Set("X-Aiclient-Quality-Once", "true")
	response := httptest.NewRecorder()
	handleProxy(response, request)
	if response.Code != 200 || response.Header().Get("X-Aiclient-Quality-Transport") != "" {
		t.Fatal("business mode altered")
	}
}

type qualityBrokenBody struct{ data []byte }

func (b *qualityBrokenBody) Read(p []byte) (int, error) {
	n := copy(p, b.data)
	b.data = b.data[n:]
	if len(b.data) == 0 {
		return n, io.ErrUnexpectedEOF
	}
	return n, nil
}
func TestQualityPipePreservesBoundedBytesOnReadFailure(t *testing.T) {
	for _, code := range []string{"invalid_grant", "insufficient_quota", "permission_denied", "server_error"} {
		wire := "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"code\":\"" + code + "\"}}}\n\n"
		var out bytes.Buffer
		if exit := forwardQualityPipeResponse(context.Background(), &qualityBrokenBody{[]byte(wire)}, &out); exit != 6 || out.String() != wire {
			t.Fatalf("lost partial bytes: exit=%d len=%d", exit, out.Len())
		}
	}
	var out bytes.Buffer
	if exit := forwardQualityPipeResponse(context.Background(), strings.NewReader(strings.Repeat("x", 16777217)), &out); exit != 4 || out.Len() != 16777216 {
		t.Fatalf("bad bound: exit=%d len=%d", exit, out.Len())
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	out.Reset()
	if exit := forwardQualityPipeResponse(ctx, strings.NewReader("partial"), &out); exit != 6 || out.String() != "partial" {
		t.Fatal("cancelled response lost bytes")
	}
}

func TestQualityPipeForwardsBeforeUpstreamFinishes(t *testing.T) {
	upstream, sender := io.Pipe()
	received, output := io.Pipe()
	defer upstream.Close()
	defer sender.Close()
	defer received.Close()
	defer output.Close()
	exited := make(chan int, 1)
	go func() { exited <- forwardQualityPipeResponse(context.Background(), upstream, output) }()
	wire := []byte("data: {\"error\":{\"code\":\"invalid_grant\"}}\n\n")
	go func() { _, _ = sender.Write(wire) }()
	delivered := make(chan error, 1)
	go func() {
		data := make([]byte, len(wire))
		_, err := io.ReadFull(received, data)
		if err == nil && string(data) != string(wire) {
			err = fmt.Errorf("changed bytes")
		}
		delivered <- err
	}()
	select {
	case err := <-delivered:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("denial buffered until upstream exit")
	}
	select {
	case code := <-exited:
		t.Fatalf("premature exit %d", code)
	default:
	}
	sender.CloseWithError(io.ErrUnexpectedEOF)
	select {
	case code := <-exited:
		if code != 6 {
			t.Fatalf("wrong exit %d", code)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("worker did not exit")
	}
}
