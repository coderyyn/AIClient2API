"""Offline checks for the local validation Dockerfile converter; no Docker calls."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
from types import SimpleNamespace
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/ops/local-validation-copy-link.py'
SPEC = importlib.util.spec_from_file_location('local_copy_link', SCRIPT)
TOOL = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(TOOL)

NODE = b'''FROM aiclient2api:node24-tests-a627288 AS testdeps
FROM local-app:h1
WORKDIR /app
COPY --from=testdeps /app/node_modules/ /app/node_modules/
COPY tests/ /app/tests/
RUN chmod 755 /app/tests
'''
GO = b'''FROM golang:1.26-alpine3.24 AS go-tools
FROM local-tests:h1
COPY --from=go-tools /usr/local/go /usr/local/go
ENV GOPROXY=off GOSUMDB=off GOTOOLCHAIN=local CGO_ENABLED=0
COPY release-go/ /build/
WORKDIR /offline
RUN --mount=type=cache,target=/go/pkg/mod \\
    cd /build && go build -mod=readonly -o tls-sidecar . && cmp tls-sidecar /app/tls-sidecar/tls-sidecar
RUN go test -count=1 ./...
'''


class CopyLinkTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='local-copy-link-test-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.context = self.root / 'context'
        self.context.mkdir()
        self.output = self.root / 'linked'
        (self.context / 'Dockerfile').write_bytes(NODE)
        (self.context / 'testgo.Dockerfile').write_bytes(GO)

    def test_only_two_insertions_preserve_all_other_bytes_and_originals(self):
        # CRLF and non-ASCII comments must survive byte-for-byte as well.
        node = NODE.replace(b'\n', b'\r\n') + '# 本地验收\r\n'.encode()
        (self.context / 'Dockerfile').write_bytes(node)
        result = TOOL.convert(self.context, self.output)
        for original, row in zip((node, GO), result):
            self.assertEqual(Path(row['input']).read_bytes(), original)
            changed = Path(row['output']).read_bytes()
            self.assertEqual(changed, original.replace(b'COPY --from=', b'COPY --link --from=', 1))
            self.assertEqual(row['inputSha256'], hashlib.sha256(original).hexdigest())
            self.assertEqual(row['outputSha256'], hashlib.sha256(changed).hexdigest())

    def test_unknown_options_sources_shapes_and_parser_directives_refused(self):
        mutations = (
            NODE.replace(b'--from=testdeps', b'--chown=1000 --from=testdeps'),
            NODE.replace(b'--from=testdeps', b'--link --from=testdeps'),
            NODE.replace(b'--from=testdeps', b'--from=unknown'),
            NODE.replace(b'/app/node_modules/ /app/node_modules/', b'/app/node_modules/ /etc/'),
            NODE.replace(b'COPY --from=', b'COPY \\\n --from='),
            NODE.replace(b'node24-tests-a627288', b'node24-tests-unknown'),
            NODE.replace(b'FROM local-app:h1', b'FROM --platform=linux/amd64 local-app:h1'),
            NODE.replace(b'FROM local-app:h1', b'FROM testdeps'),
            NODE + b'COPY --from=unknown /a /b\n',
            NODE + b'FROM extra\n',
            NODE + b'COPY --from=testdeps /app/node_modules/ /app/node_modules/\n',
            b'# syntax=custom/frontend\n' + NODE,
            b'# escape=`\n' + NODE,
            NODE + b'RUN <<EOF\necho fixture\nEOF\n',
            NODE + b'RUN echo unfinished \\',
            b'\xef\xbb\xbf' + NODE,
        )
        for data in mutations:
            with self.subTest(data=data):
                with self.assertRaises(ValueError):
                    TOOL.transform(data, *TOOL.SPECS[0][2:])

    def test_bad_second_input_creates_no_output(self):
        (self.context / 'testgo.Dockerfile').write_bytes(GO.replace(b'golang:1.26', b'golang:1.25'))
        with self.assertRaises(ValueError):
            TOOL.convert(self.context, self.output)
        self.assertFalse(self.output.exists())
        self.assertEqual((self.context / 'Dockerfile').read_bytes(), NODE)

    def test_source_stage_must_be_unmodified(self):
        for name, template in [('Dockerfile', NODE), ('testgo.Dockerfile', GO)]:
            path = self.context / name
            for extra in [b'RUN touch /probe', b'COPY package.json /probe', b'ENV TAG=changed']:
                with self.subTest(name=name, extra=extra):
                    path.write_bytes(template.replace(b'\nFROM ', b'\n' + extra + b'\nFROM ', 1))
                    with self.assertRaises(ValueError):
                        TOOL.convert(self.context, self.output)
                    self.assertFalse(self.output.exists())
                    path.write_bytes(template)
        with self.assertRaises(ValueError):
            TOOL.transform(b'ARG BRANCH=work\n' + NODE, *TOOL.SPECS[0][2:])

    def test_ambiguous_newlines_and_split_copy_refused(self):
        bad = [NODE.replace(b'COPY --from', b'# note' + s.encode() + b'COPY --from')
               for s in ('\u2028', '\u2029', '\x85', '\x1c', '\r', '\f', '\v')]
        bad.extend([NODE + b'COPY --fr\\\nom=testdeps /a /b\n',
                    NODE + b'CO\\\nPY --from=testdeps /a /b\n'])
        for src in bad:
            with self.subTest(src=src):
                (self.context / 'Dockerfile').write_bytes(src)
                with self.assertRaises(ValueError):
                    TOOL.convert(self.context, self.output)
                self.assertFalse(self.output.exists())

    def test_ambiguous_run_tail_cannot_hide_copy(self):
        for count in (2, 3, 4):
            for ending in (b'\n', b' \t\r\n'):
                with self.subTest(count=count, ending=ending):
                    data = NODE + b'RUN echo ok ' + b'\\' * count + ending
                    data += b'COPY --from=testdeps /app/node_modules/ /probe/\n'
                    (self.context / 'Dockerfile').write_bytes(data)
                    with self.assertRaisesRegex(ValueError, 'ambiguous trailing escape'):
                        TOOL.convert(self.context, self.output)
                    self.assertFalse(self.output.exists())

    def test_existing_or_overlapping_output_refused(self):
        for output in (self.context, self.context / 'linked', self.root.parent / 'outside'):
            with self.subTest(output=output), self.assertRaises(ValueError):
                TOOL.convert(self.context, output)
        self.output.mkdir()
        marker = self.output / 'Dockerfile.link'
        marker.write_bytes(b'keep')
        with self.assertRaises(ValueError):
            TOOL.convert(self.context, self.output)
        self.assertEqual(marker.read_bytes(), b'keep')

    def test_file_specific_ignore_and_traversal_refused(self):
        ignore = self.context / 'Dockerfile.dockerignore'
        ignore.write_bytes(b'*.secret\n')
        with self.assertRaises(ValueError):
            TOOL.convert(self.context, self.output)
        self.assertFalse(self.output.exists())
        with self.assertRaises(ValueError):
            TOOL.checked_path(self.root / '..' / self.root.name)
        for path in ('//server/share/context', '\\\\?\\C:\\context'):
            with self.subTest(path=path), self.assertRaises(ValueError):
                TOOL.checked_path(path)

    def test_hardlinked_input_refused(self):
        source = self.context / 'Dockerfile'
        os.link(source, self.root / 'hardlink')
        with self.assertRaises(ValueError):
            TOOL.convert(self.context, self.output)
        self.assertFalse(self.output.exists())

    def test_reparse_and_symlink_detection_without_creation_privileges(self):
        for info in (SimpleNamespace(st_mode=0o040755, st_file_attributes=0x400),
                     SimpleNamespace(st_mode=0o120777, st_file_attributes=0)):
            with self.subTest(info=info), patch.object(Path, 'lstat', return_value=info):
                with self.assertRaisesRegex(ValueError, 'reparse points'):
                    TOOL.checked_path(self.context)

    def test_symlink_input_or_parent_refused_when_supported(self):
        alias = self.root / 'alias'
        try:
            alias.symlink_to(self.context, target_is_directory=True)
        except OSError as error:
            self.skipTest('symlink creation unavailable: ' + str(error))
        with self.assertRaises(ValueError):
            TOOL.convert(alias, self.output)
        (self.context / 'Dockerfile').unlink()
        (self.root / 'node-source').write_bytes(NODE)
        (self.context / 'Dockerfile').symlink_to(self.root / 'node-source')
        with self.assertRaises(ValueError):
            TOOL.convert(self.context, self.output)

    def test_cli_json_and_explicit_error_without_executing_input(self):
        args = [sys.executable, str(SCRIPT), '--context-dir', str(self.context),
                '--output-dir', str(self.output)]
        success = subprocess.run(args, capture_output=True, text=True, timeout=10)
        self.assertEqual(success.returncode, 0, success.stderr)
        self.assertEqual(len(json.loads(success.stdout)), 2)
        refused = subprocess.run(args, capture_output=True, text=True, timeout=10)
        self.assertEqual(refused.returncode, 2)
        self.assertIn('refused:', refused.stderr)


if __name__ == '__main__':
    unittest.main()
