from pathlib import Path
import shutil, hashlib, json, subprocess as sp
def digest(path): return hashlib.sha256(path.read_bytes()).hexdigest()
D=Path(__file__).parent.resolve()
out=D/'candidate'
source=Path('F:/work/debug+dev/tmp/herdr-codex-authority-20260921/target/release/herdr.exe')
old=Path('F:/soft/Herdr/bin').resolve()
assert digest(old/'herdr.exe')==digest(D/'herdr.exe')
assert digest(source)!=digest(D/'herdr.exe')
out.mkdir(exist_ok=True)
shutil.copy2(source,out/'herdr.exe')
shutil.copy2(old/'ssh.exe',out/'ssh.exe')
for name in ['conpty','THIRD-PARTY-NOTICES']:shutil.copytree(old/name,out/name,dirs_exist_ok=True)
version=sp.check_output([out/'herdr.exe','--version'],creationflags=sp.CREATE_NO_WINDOW).decode().strip()
meta={'version':version,'base':str(old),'old_sha256':digest(old/'herdr.exe'),'sha256':digest(out/'herdr.exe'),'source':str(source)}
print(meta,flush=True)
(out/'local-build.json').write_text(json.dumps(meta,indent=2),'utf8')
