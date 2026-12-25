import subprocess as sp, psutil, json, time, shutil, pathlib, urllib.request, sys
D=pathlib.Path(__file__).parent
state=D.parent/'watcher-state.json'
def read():return json.loads(state.read_text('utf8'))
def run(*a):return sp.run(a,creationflags=sp.CREATE_NO_WINDOW,capture_output=True)
def clear(pid):
    p=psutil.Process(pid)
    assert p.name()=='node.exe'
    assert not [s for s in p.children() if s.name()!='conhost.exe']
    return p
def watch(task=None):
    return sp.Popen(['powershell.exe','-NoProfile','-ExecutionPolicy','Bypass','-File','C:/Users/user/.agents/skills/background-local-service/scripts/check-no-window.ps1','-Seconds','30']+(['-Task',task] if task else []),creationflags=sp.CREATE_NO_WINDOW,stdout=sp.PIPE,stderr=sp.STDOUT)
def report(proc):
    out=proc.communicate(timeout=110)[0]
    print('window check',proc.returncode, [s for s in out.decode(errors='replace').splitlines() if s.startswith(('OK','ERROR','WARNING','PASS','FAIL'))],flush=True)
def task(name,pid):
    old=clear(pid)
    assert not run('schtasks.exe','/End','/TN',name).returncode
    try:old.wait(15)
    except psutil.TimeoutExpired:
        print('still running',pid);raise
    time.sleep(2)
    proc=watch(name)
    report(proc)
if sys.argv[1]=='park':
    expected=int(sys.argv[2]) if len(sys.argv)>2 else 33480
    assert read()['pid']==expected and not read()['pending'] and not read()['recovery_running']
    assert psutil.Process(expected).cmdline()[1]==str(D.parent.parent.resolve()/'watcher.mjs')
    shutil.copy2(state,D/f'previous-state-{expected}.json')
    task('HerdrSessionParking',expected)
    print('watcher',read()['pid'],read()['connected'],read()['last_error'])
if sys.argv[1]=='sg':
    old=clear(66836)
    assert 'sg-core' in old.cwd()
    proc=watch()
    time.sleep(7)
    try:
        with urllib.request.urlopen(urllib.request.Request('http://127.0.0.1:9870/api/restart/sg-core',method='POST',data=b''),timeout=45) as r:print('restart sg',r.status)
    finally:report(proc)
if sys.argv[1]=='tq':
    task('TaskQuay Local Server',68352)
if sys.argv[1]=='orphan-tq':
    old=clear(68352)
    owner=old.parent()
    assert owner.pid==45704 and owner.cmdline()[-1]==r'C:\Users\user\.taskquay-trial\server-supervisor.ps1'
    assert old.cmdline()[1:]==[r'F:\work\research-build\taskquay\dist\cli.js','serve']
    assert not psutil.pid_exists(72352)
    owner.terminate();owner.wait(30)
    if old.is_running():
        old.terminate();old.wait(30)
    report(watch('TaskQuay Local Server'))
    print('health',urllib.request.urlopen('http://127.0.0.1:7676/healthz',timeout=10).status)
if sys.argv[1]=='sample':
    procs=[psutil.Process(read()['pid']),psutil.Process(28976)]
    for c in psutil.net_connections('tcp'):
        if c.laddr.port in (7676,8789) and c.status=='LISTEN' and c.pid and not any(p.pid==c.pid for p in procs):procs.append(psutil.Process(c.pid))
    def snap():return [(p.cpu_times()[:2],p.io_counters()) for p in procs]
    start=time.monotonic();a=snap();offset=(D.parent/'watcher.log').stat().st_size
    print('begin',time.ctime(),[p.pid for p in procs],read()['stats'],flush=True)
    for i in [60,600]:
        time.sleep(max(0,start+i-time.monotonic()))
        b=snap();elapsed=time.monotonic()-start
        print('elapsed',elapsed,time.ctime(),read()['stats'])
        for p,(x,y),(xx,yy) in zip(procs,a,b):
            print(p.pid,p.name(),[round((v-u)*100/elapsed,4) for u,v in zip(x,xx)],[v-u for u,v in zip(y,yy)])
        print('events',[(x['event'],x.get('reason')) for x in map(json.loads,(D.parent/'watcher.log').read_bytes()[offset:].splitlines()) if x['event'] not in ['sidebar-grouped']][:25],flush=True)
