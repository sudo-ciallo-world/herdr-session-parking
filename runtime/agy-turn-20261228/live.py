import os, time, subprocess as sp, json, uuid, shutil, sqlite3, hashlib, re
from pathlib import Path

root=Path(__file__).parent.resolve()
name='turnlab-'+uuid.uuid4().hex[:8]
lab=root/name
lab.mkdir()
exe=Path('F:/soft/Herdr/bin/herdr.exe').resolve()
server=Path('F:/soft/Herdr/bin.before-waiting-20261227/herdr.exe').resolve()
cfg=lab/'config/herdr'
(cfg/'agent-detection').mkdir(parents=True)
live=Path(os.environ['APPDATA'])/'herdr'
(cfg/'config.toml').write_text((live/'config.toml').read_text('utf8').replace('[experimental]', '[experimental]\nallow_nested = true'),encoding='utf8')
manifest=(live/'agent-detection/agy.toml').read_text('utf8')
if os.getenv('BLIND'):
    manifest=manifest.split('[[rules]]')[0]+'[[rules]]\nid="no_matching_text"\nstate="working"\npriority=100\nregion="whole_recent"\ncontains=["UNMATCHED_SENTINEL_XYZ721"]\n'
(cfg/'agent-detection/agy.toml').write_text(manifest,encoding='utf8')
env={k:v for k,v in os.environ.items() if not k.startswith(('HERDR_','CODEX_','XDG_'))}
env.update(XDG_CONFIG_HOME=str(cfg.parent), XDG_STATE_HOME=str(lab/'state'), HERDR_CONFIG_PATH=str(cfg/'config.toml'))
kwargs=dict(env=env, cwd=lab, creationflags=sp.CREATE_NO_WINDOW, stdin=sp.DEVNULL)
def cli(*args,session=name):
    assert session in [name,name+'-view']
    p=sp.run([exe,'--session',session,*args],**kwargs,capture_output=True,timeout=12,encoding='utf8')
    if p.returncode:raise RuntimeError((args,p.stdout[:240],p.stderr[:240]))
    return json.loads(p.stdout)['result'] if p.stdout.startswith('{"id":') else p.stdout
def info():
    return cli('pane','get',pid)['pane']
def txt():
    return cli('pane','read',pid,'--source','visible','--format','text','--raw')
def key(k):
    cli('pane','send-keys',pid,k)
def color():
    frame=cli('pane','read',view,'--source','visible','--format','ansi','--raw',session=name+'-view')
    for line in frame.splitlines():
        plain=re.sub(r'\x1b\[[\d;:]*m','',line)
        m=re.search(r'([○●✓◐·])\s*agy\b',plain)
        if m:
            rgb=re.findall(r'38[;:]2[;:](\d+)[;:](\d+)[;:](\d+)',line.split(m[1],1)[0])
            if rgb:return (m[1],'#%02x%02x%02x'%tuple(map(int,rgb[-1])))
def sql(f,q,*args):
    with sqlite3.connect(f.as_uri()+'?mode=ro',uri=True,timeout=0.1) as db:
        return db.execute(q,args).fetchall()
print(name,flush=True)
status=cli('status','server')
assert 'not running' in status and f'\\{name}\\' in status,status
p=sp.Popen([server,'--session',name,'server'],**kwargs,stdout=sp.DEVNULL,stderr=sp.DEVNULL)
try:
    for _ in range(50):
        time.sleep(.2)
        if 'status: running' in cli('status','server'):break
    assert p.poll() is None
    home=cli('workspace','create','--cwd',str(lab),'--label','lab','--focus')['root_pane']
    pid=cli('tab','create','--workspace',home['workspace_id'],'--cwd','F:/work/debug+dev','--label','test','--no-focus')['root_pane']['pane_id']
    assert 'not running' in cli('status','server',session=name+'-view')
    outer=sp.Popen([server,'--session',name+'-view','server'],**kwargs,stdout=sp.DEVNULL,stderr=sp.DEVNULL)
    for _ in range(50):
        time.sleep(.2)
        if 'status: running' in cli('status','server',session=name+'-view'):break
    view=cli('workspace','create','--cwd',str(lab),'--label','view','--focus',session=name+'-view')['root_pane']['pane_id']
    time.sleep(2)
    client=Path('F:/work/debug+dev/herdr-retention-color-20261029/test-client.py')
    cli('pane','run',view,f"& 'C:/Python314/python.exe' '{client}' '{exe}' '{name}'",session=name+'-view')
    testsettings=lab/'test-settings.json'
    testsettings.write_text('{"toolPermission":"request-review"}',encoding='utf8')
    mode="--settings '"+str(testsettings)+"'" if os.getenv('PERM') else '--mode auto'
    cli('pane','run',pid,"[IO.File]::WriteAllText('"+str(lab/'socket')+"',$env:HERDR_SOCKET_PATH); agy --model gemini-4-neon-high "+mode)
    for _ in range(60):
        time.sleep(.65)
        if info().get('agent')=='agy' and ('Gemini' in txt() or 'Neon' in txt()): break
    print('ready',info().get('agent'),cli('agent','explain',pid),flush=True)
    assert info().get('agent')=='agy'
    socket=(lab/'socket').read_text()
    assert name in socket and socket!=os.environ['HERDR_SOCKET_PATH'],socket
    keypath=hashlib.sha256(socket.lower().encode()).hexdigest()[:20]
    ev=root.parent/'agy-events'/keypath
    print('socket',socket,keypath,flush=True)
    if (root/'probe.mjs').exists():
        probe=sp.Popen(['node',str(root/'probe.mjs'),socket],**kwargs,stdout=(lab/'probe.log').open('wb'),stderr=sp.STDOUT)
    time.sleep(2)
    prompt='仅测试交互。现在仅用 ask_question 工具让我在 Alpha 和 Beta 之间单选，等我选择后只回复 OK，禁止其他工具和操作。'
    if os.getenv('PERM'):prompt="仅测试终端确认提示。只用 run_command 在 PowerShell 执行 Write-Output 'HerdrPermissionProbe'，请求执行确认，禁止其他操作。命令执行或拒绝后只回复 OK。"
    cli('pane','send-text',pid,prompt)
    time.sleep(.65)
    key('enter')
    db=Path.home()/'.gemini/antigravity-cli'
    start=time.monotonic()
    prev=None
    for i in range(250):
        time.sleep(.52)
        a=info()
        sid=a.get('tokens',{}).get('agy_title_session')
        data=[]
        if sid:
            try:
                data=sql(db/'conversation_summaries.db','select status,step_count,has_waiting_steps from conversation_summaries where conversation_id=?',sid)
                data+=sql(db/'conversations'/(sid+'.db'),'select idx,step_type,status,length(permissions) from steps order by idx desc limit 4')
            except Exception as e:data.append(str(e))
        events=[json.loads(f.read_text())['event'] for f in ev.glob('*.json')]
        val=(a.get('agent_status'),sid,data,events,a.get('tokens',{}).get('agy_turn'),color())
        if prev!=val or i%12==0:
            print(round(time.monotonic()-start,1),val[0],str(val[-1]),a.get('tokens',{}).get('agy_lifecycle'),flush=True)
            with (lab/'results.txt').open('a',encoding='utf8') as out: print(round(time.monotonic()-start,1),val,cli('agent','explain',pid),file=out)
            (lab/'frame.txt').write_text(txt(),encoding='utf8')
            prev=val
        if (lab/'choose').exists():
            (lab/'choose').unlink()
            frame=txt()
            if 'Alpha' in frame and 'Beta' in frame and ('skip' in frame.lower() or a.get('agent_status')=='blocked'):
                key('enter')
                print('selected',flush=True)
        if (lab/'finish').exists():break
        if (lab/'decline').exists() and os.getenv('PERM') and a.get('agent_status')=='blocked':
            (lab/'decline').unlink()
            key('esc')
        if (lab/'focus').exists():
            (lab/'focus').unlink()
            cli('agent','focus',pid)
finally:
    if 'probe' in globals() and probe.poll() is None:probe.terminate();probe.wait(timeout=6)
    if 'outer' in globals() and outer.poll() is None:
        cli('server','stop',session=name+'-view')
        outer.wait(timeout=12)
    if p.poll() is None:
        try:
            cli('server','stop')
            p.wait(timeout=12)
        except Exception:
            if p.poll() is None:p.terminate();p.wait(timeout=6)
