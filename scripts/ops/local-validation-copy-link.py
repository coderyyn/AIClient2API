"""Copy two known local validation Dockerfiles with isolated dependency COPY layers.

Never builds an image or executes input. Output must be a new sibling directory
of the prepared context so generated files cannot enter that build context.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys


SPECS = (
    ('Dockerfile', 'Dockerfile.link',
     'FROM aiclient2api:node24-tests-a627288 AS testdeps',
     'COPY --from=testdeps /app/node_modules/ /app/node_modules/'),
    ('testgo.Dockerfile', 'testgo.link.Dockerfile',
     'FROM golang:1.26-alpine3.24 AS go-tools',
     'COPY --from=go-tools /usr/local/go /usr/local/go'),
)


def checked_path(value):
    """Reject links, junctions and lexical traversal before resolving a path."""
    if str(value).replace('\\', '/').startswith('//'):
        raise ValueError('network and device paths are not allowed')
    path = Path(value)
    if '..' in path.parts:
        raise ValueError('parent traversal is not allowed')
    path = Path(os.path.abspath(path))
    for part in (*reversed(path.parents), path):
        if not os.path.lexists(part):
            continue
        info = part.lstat()
        if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & 0x400:
            raise ValueError('symlinks and reparse points are not allowed')
    return path


def transform(data, declaration, copy):
    """Validate logical instructions, then insert one option into one raw line."""
    text = data.decode('utf-8')
    if text.startswith('\ufeff') or '\x00' in text:
        raise ValueError('UTF-8 without BOM or NUL required')
    if re.search(r'\r(?!\n)|[\v\f\x1c-\x1e\x85\u2028\u2029]', text):
        raise ValueError('only LF and CRLF line endings are supported')
    lines = text.splitlines(keepends=True)
    instructions = []
    pending = []
    start = 0
    for index, raw in enumerate(lines):
        line = raw.rstrip('\r\n')
        if line.lstrip().startswith('#'):
            if re.match(r'\s*#\s*(syntax|escape)\s*=', line, re.I):
                raise ValueError('custom Dockerfile parser directives are unsupported')
            continue
        if not line.strip():
            continue
        if '<<' in line:
            raise ValueError('heredocs are unsupported')
        if not pending:
            start = index
        pending.append(line)
        tail = line.rstrip(' \t')
        if tail.endswith('\\\\'):
            raise ValueError('ambiguous trailing escape sequence')
        if tail.endswith('\\'):
            if not re.match(r'^[ \t]*RUN[ \t]+', pending[0], re.I):
                raise ValueError('only RUN may use a line continuation')
            continue
        logical = ' '.join(pending)
        match = re.match(r'^\s*([A-Za-z]+)\s+(.*)$', logical)
        if not match:
            raise ValueError('unrecognized Dockerfile instruction')
        instructions.append((match[1].upper(), logical, start, index))
        pending = []
    if pending:
        raise ValueError('unfinished continuation')
    stages = [row for row in instructions if row[0] == 'FROM']
    if len(stages) != 2 or stages[0][1] != declaration:
        raise ValueError('expected the known dependency stage and one application stage')
    if instructions[:2] != stages:
        raise ValueError('the source stage must contain only its FROM instruction')
    if not re.fullmatch(r'FROM [A-Za-z0-9][A-Za-z0-9_.:/@-]*', stages[1][1]):
        raise ValueError('application FROM must be a plain image reference')
    if stages[1][1].split()[1].lower() in ('testdeps', 'go-tools', 'scratch'):
        raise ValueError('application parent must be an existing application image')
    candidates = [row for row in instructions
                  if row[0] == 'COPY' and re.search(r'--from(?:=|\s)', row[1], re.I)]
    if len(candidates) != 1:
        raise ValueError('expected exactly one dependency COPY --from')
    candidate = candidates[0]
    if candidate[1] != copy or candidate[2] != candidate[3] or candidate[2] <= stages[1][3]:
        raise ValueError('only the exact standalone dependency COPY is supported')
    index = candidate[2]
    lines[index] = lines[index].replace('COPY --from=', 'COPY --link --from=', 1)
    return ''.join(lines).encode('utf-8')


def convert(context_dir, output_dir):
    context = checked_path(context_dir)
    output = checked_path(output_dir)
    if not context.is_dir() or context == output or context.parent != output.parent:
        raise ValueError('context and new output must be distinct sibling test directories')
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', output.name):
        raise ValueError('output directory name must be a simple local name')
    if os.path.lexists(output):
        raise ValueError('output directory already exists; refusing to overwrite')
    prepared = []
    for source_name, target_name, declaration, copy in SPECS:
        source = checked_path(context / source_name)
        if not source.is_file() or source.stat().st_nlink != 1:
            raise ValueError('input must be an ordinary independent file')
        if os.path.lexists(context / (source_name + '.dockerignore')):
            raise ValueError('Dockerfile-specific ignore rules would change with the output name')
        original = source.read_bytes()
        prepared.append((source, target_name, original, transform(original, declaration, copy)))
    # Validate both files before creating anything. Never use write_text on an
    # existing path: exclusive creation also refuses accidental concurrent reuse.
    output.mkdir(mode=0o700)
    result = []
    for source, target_name, original, converted in prepared:
        target = output / target_name
        with target.open('xb') as stream:
            stream.write(converted)
        result.append({'input': str(source), 'output': str(target),
                       'inputSha256': hashlib.sha256(original).hexdigest(),
                       'outputSha256': hashlib.sha256(converted).hexdigest()})
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--context-dir', required=True)
    parser.add_argument('--output-dir', required=True)
    args = parser.parse_args()
    try:
        result = convert(args.context_dir, args.output_dir)
    except (OSError, ValueError) as error:
        parser.exit(2, 'refused: ' + str(error) + '\n')
    print(json.dumps(result, ensure_ascii=True))


if __name__ == '__main__':
    main()
