#!/bin/bash
# Optional, pinned companion to scripts/fetch-orca-server.sh. Never install the deb.
set -euo pipefail
cd "$(dirname "$0")/.."
server=app/server
version=1.4.327
digest=9e3226c6688f91e1f41ca586917ae042244069f24495fb076164b45f16085ab9
test "$(head -n 1 "$server/VERSION")" = "orca $version"
grep -Fxq 'target linux-x64-glibc' "$server/VERSION"
echo "aed868b35c3e378e5000393d178b91418b37ab4da01688a303f545414064b14e  $server/orcad/out/cli/index.js" | sha256sum -c -
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -q --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL --retry 2 --max-time 900 --max-filesize 300000000 \
  "https://github.com/stablyai/orca/releases/download/v$version/orca-ide_${version}_amd64.deb" -o "$tmp/orca.deb"
echo "$digest  $tmp/orca.deb" | sha256sum -c -
# Only take regular files selected by the authenticated upstream manifest.
dpkg-deb --fsys-tarfile "$tmp/orca.deb" > "$tmp/data.tar"
python3 - "$tmp/data.tar" "$server" <<'PY'
import hashlib, json, pathlib, re, sys, tarfile, tempfile
server = pathlib.Path(sys.argv[2])
out = server / 'fn-web'
out.mkdir(exist_ok=True)
prefix = './opt/Orca/resources/app.asar.unpacked/out/renderer/'
manifest = '.orca-web-client-files.json'
with tarfile.open(sys.argv[1]) as archive, tempfile.TemporaryDirectory(dir=out) as stage:
    root = pathlib.Path(stage) / 'renderer'
    def read(name):
        member = archive.getmember(name)
        if not member.isfile() or member.size > 64*1024*1024:
            raise ValueError(name)
        return archive.extractfile(member).read()
    raw = read(prefix + manifest)
    files = json.loads(raw)
    if not isinstance(files, list) or len(set(files)) != len(files) or 'web-index.html' not in files:
        raise ValueError('bad renderer list')
    hashes = {}
    for name in files + [manifest]:
        if not re.fullmatch(r'[a-zA-Z0-9._-]+(?:/[a-zA-Z0-9._-]+)*', name) or set(name.split('/')) & {'.','..'}:
            raise ValueError(name)
        data = read(prefix + name)
        dest = root / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)
        hashes[name] = hashlib.sha256(data).hexdigest()
    index = json.dumps(hashes, sort_keys=True, separators=(',', ':')).encode()
    if hashlib.sha256(index).hexdigest() != '9cf9f1ed8debcb39c8eb0ae82d341b7ed6f43155ee363f722f0e1de985c303d6':
        raise ValueError('unexpected renderer index')
    (root / '.fn-integrity.json').write_bytes(index)
    for name in ['LICENSE.electron.txt', 'LICENSES.chromium.html']:
        (out / name).write_bytes(read('./opt/Orca/' + name))
    root.rename(out / 'renderer')
PY
