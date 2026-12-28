"""Verify two turns in our own unfocused, parent-linked AGY tab."""
import json, os, re, subprocess as sp, time, uuid
from pathlib import Path

def cli(*args):
    p=sp.run(['F:/soft/Herdr/bin/herdr.exe',*args],capture_output=True,encoding='utf8',
             timeout=40,creationflags=sp.CREATE_NO_WINDOW,stdin=sp.DEVNULL)
    if p.returncode:raise RuntimeError((args[:2],p.stderr[:120]))
    return json.loads(p.stdout)['result'] if p.stdout.startswith('{"id":') else p.stdout

def read(pane):
    return cli('pane','get',pane)['pane']

own=os.environ['HERDR_PANE_ID']
parent=read(own)['agent_session']['value']
title=next(a['title'] for a in cli('agent','list')['agents'] if a['pane_id']==own)
workspace=next(w['workspace_id'] for w in cli('workspace','list')['workspaces'] if w['label']=='debug+dev')
assert read(own)['workspace_id']==workspace and parent and title
alias='turncheck-'+uuid.uuid4().hex[:8]
created=cli('tab','create','--workspace',workspace,'--cwd','F:/work/debug+dev','--label',title,'--no-focus')['root_pane']
pid=created['pane_id']
term=read(pid)['terminal_id']
assert pid!=own
start=time.monotonic()
events=[]
def record(*items):
    event=[round(time.monotonic()-start,2),*items]
    print(*event,flush=True)
    events.append(event)
    Path(__file__).with_name('installed-result.json').write_text(json.dumps(events,indent=2),encoding='utf8')
def check():
    a=read(pid)
    assert a['terminal_id']==term and not a.get('focused') and a['tab_id']==created['tab_id']
    return a
def attach():
    check()
    cli('pane','report-metadata',pid,'--source','custom:spawn-link','--token','spawned_by='+parent)
    cli('pane','report-metadata',pid,'--source','custom:turn-probe','--title',title)
    assert check()['tokens']['spawned_by']==parent
record('new',pid)
try:
    attach()
    time.sleep(2)
    check()
    cli('agent','start',alias,'--kind','agy','--pane',pid,'--','--model','gemini-4-neon-high','--mode','auto')
    attach()
    assert check()['agent']=='agy'
    time.sleep(1.0)
    for turn,prompt in enumerate(['交互测试。只调用 ask_question 工具让我在 Alpha 和 Beta 之间单选，等我选择后只回复 OK，禁止其他操作。','再次测试。请直接只回复 OK，不使用工具。']):
        a=check()
        assert a['tokens']['spawned_by']==parent
        cli('agent','prompt',alias,prompt)
        deadline=time.monotonic()+80
        last=None
        selected=False
        busy=False
        while time.monotonic()<deadline:
            time.sleep(.45)
            a=check()
            tokens=a.get('tokens',{})
            assert a['agent']=='agy' and tokens.get('spawned_by')==parent
            status=a['agent_status']
            value=(status,tokens.get('agy_lifecycle'),tokens.get('agy_turn'),tokens.get('agy_db_state'))
            if last!=value:
                record(turn+1,*value)
                last=value
            if value[1]=='working':busy=True
            if turn==0 and status=='blocked' and value[1]=='blocked' and not selected:
                text=cli('pane','read',pid,'--source','visible','--format','text','--raw')
                text=re.sub(r'\x1b\[[\d;:]*m','',text)
                if 'Alpha' in text and 'Beta' in text and 'esc skip' in text.lower() and 'Question 1/1' in text:
                    assert check()['agent_status']=='blocked'
                    cli('pane','send-keys',pid,'enter')
                    selected=True
                    record('answered-test-only')
            if busy and value==('done','idle','idle','idle') and (turn or selected):
                time.sleep(5)
                assert check()['agent_status']=='done'
                record('remains-done',turn+1)
                break
        else:raise RuntimeError('timed out')
finally:
    a=check()
    if a.get('tokens',{}).get('spawned_by')==parent and a.get('agent') in (None,'agy'):
        cli('pane','close',pid)
        record('closed',pid)
