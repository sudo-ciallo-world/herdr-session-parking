import os,sys,time,json,pathlib,subprocess as sp,threading,shutil,traceback
sys.path.insert(0,os.getcwd())
import verify_park_matrix as m
from verify_park_matrix import cli,get,read,move,wait,rpc,snap,launch,parking,ENV,ROOT
kind=sys.argv[1]
lab=ROOT/'runtime/review25'/(kind+os.environ.get('LAB_RUN',''))
if os.environ.get('LAB_CANDIDATE')=='1':
 m.EXE=str(lab.parent/'candidate/herdr.exe')
lab.mkdir(exist_ok=True)
state=lab/'lab.json'
def log(*a):print(time.strftime('%H:%M:%S'),*a,flush=True)
def init():
 m.RUN.mkdir()
 ENV['PATH']='F:\\work\\research-build\\agy-codex-colors\\bin;'+ENV['PATH']
 server=launch('server',[m.EXE,'--session',m.SESSION,'server'])
 watcher=None
 try:
  wait(lambda:cli('workspace','list'))
  root=cli('workspace','create','--cwd',str(m.RUN),'--label','debug+dev')['root_pane']
  sessions=cli('session','list','--json')
  sock=next(x['socket_path'] for x in (sessions['sessions'] if isinstance(sessions,dict) else sessions) if x['name']==m.SESSION)
  assert m.SESSION in sock
  os.environ['HERDR_SOCKET_PATH']=sock
  ENV.update(HERDR_SOCKET_PATH=sock,HERDR_ENV='1')
  watcher=launch('listener',['node',str(ROOT/'watcher.mjs')])
  wait(lambda:any(p.get('tokens',{}).get('sidebar_separator')=='workspace-retention' for p in snap()['panes']))
  p=cli('tab','create','--workspace',root['workspace_id'],'--cwd',str(m.RUN),'--label','REVIEW25-'+kind,'--no-focus')['root_pane']
  wait(lambda:read(p).strip().endswith('>'))
  state.write_text(json.dumps(dict(session=m.SESSION,run=str(m.RUN),socket=sock,pane=p)),encoding='utf8')
  cmd={'claude':'claude --model haiku','codex':'codex','agy':'agy --model gemini-4-neon-high --mode auto'}[kind]
  cli('pane','run',p['pane_id'],cmd)
  log(m.SESSION,p['pane_id'],watcher.pid)
  for _ in range(5400):
   if (lab/'end').exists():
    (lab/'end').unlink();break
   if (lab/'restart').exists():
    (lab/'restart').unlink();watcher.terminate();watcher.wait(8)
    watcher=launch('listener',['node',str(ROOT/'watcher.mjs')]);log('restarted',watcher.pid)
   time.sleep(.5)
  rpc('tab.close',{'tab_id':p['tab_id']});log('closed',p['pane_id'])
 finally:
  try:
   if watcher and watcher.poll() is None:watcher.terminate();watcher.wait(60)
  finally:
   if server.poll() is None:cli('server','stop');server.wait(60)
  log('server stopped',server.pid)
if sys.argv[2]=='start':init();sys.exit()
s=json.loads(state.read_text());m.RUN=R=pathlib.Path(s['run']);m.SESSION=s['session'];p=s['pane'];pid=p['pane_id']
assert m.SESSION.startswith('park-matrix-') and m.SESSION in s['socket']
os.environ.update(HERDR_SOCKET_PATH=s['socket'],HERDR_PARKING_RUNTIME=str(R),HERDR_SESSION=m.SESSION)
ENV.update(HERDR_SOCKET_PATH=s['socket'],HERDR_SESSION=m.SESSION,HERDR_PARKING_RUNTIME=str(R))
ENV.update(XDG_CONFIG_HOME=str(R/'config'),XDG_STATE_HOME=str(R/'state'),HERDR_BG_TASKS_DIR=str(R/'claude-bg'),HERDR_AGY_BG_DIR=str(R/'agy-bg'))
os.environ.update(XDG_CONFIG_HOME=str(R/'config'),XDG_STATE_HOME=str(R/'state'))
def live():return get(p)
def sid():return parking.live_session(live())
def screen():return read(p)
def key(k):cli('pane','send-keys',pid,k)
def send(text):m.send(p,text,'codex-submit' if kind=='codex' else 'enter')
def show():
 a=live();log(a.get('agent'),a.get('agent_status'),a.get('title'),sid(),a.get('tokens'),a.get('revision'));print(screen()[-1100:]);print((R/'watcher.log').read_text('utf8').splitlines()[-2:])
def ready():return parking.prepare_auto(pid,live(),sid())
def restart():
 old=json.loads((R/'watcher-state.json').read_text())['pid']
 (lab/'restart').touch()
 wait(lambda:json.loads((R/'watcher-state.json').read_text())['pid']!=old)
def close():(lab/'end').touch()
exec(sys.argv[2])
