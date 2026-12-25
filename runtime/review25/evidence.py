import subprocess as sp, pathlib, shutil, datetime, collections, json, os, re, psutil
D=pathlib.Path(__file__).resolve().parent
root=D.parent.parent
herdr=pathlib.Path('F:/work/debug+dev/herdr-freeze-fix-20261010/source-0.9.3/src')
groups=[
 ('park',root,'agent_adapters.py exit-follow.mjs movement-state.mjs parking-policy.mjs parking.py spawn-links.mjs watcher.mjs wake_launch.py session-transition.mjs session-transition.test.mjs test_session_transition.py'),
 ('sg',root.parent/'sg-core','herdr-feed.mjs interaction.mjs step-sync.mjs test/herdr-reply-state.test.mjs'),
 ('tq',root.parent/'taskquay/src','session-graph-agents.test.ts session-graph-agents.ts session-graph-herdr-changes.test.ts session-graph-herdr-changes.ts'),
 ('tq',root.parent/'taskquay/dist','session-graph-agents.js session-graph-herdr-changes.js'),
 ('herdr',herdr,'detect/mod.rs platform/windows.rs')]
def diffstat():
    rows=[];ins=outs=0
    with (D/'diff.log').open('w',encoding='utf8') as f:
        for key,folder,files in groups:
            for name in files.split():
                old=D/'base'/key/name
                new=folder/name
                assert new.exists()
                old=old if old.is_file() else '/dev/null'
                def git(flag):
                    result=sp.run(['git','diff','--no-index',flag,'--',old,new],creationflags=sp.CREATE_NO_WINDOW,capture_output=True)
                    assert result.returncode==1,(name,result.stderr)
                    return result.stdout.decode('utf8',errors='replace')
                f.write(git('--stat'))
                added,removed=map(int,git('--numstat').split('\t')[:2])
                label=key+('/'+folder.name if key in ['herdr','tq'] else '')
                rows.append(f'{label}/{name} | +{added} -{removed}')
                ins+=added;outs+=removed
    rows.append(f'{len(rows)} files changed, {ins} insertions(+), {outs} deletions(-)')
    (D/'diffstat.txt').write_text('\n'.join(rows),'utf8')
    print('\n'.join(rows))
def trace():
    paths=collections.Counter()
    with (D/'herdr.csv').open(errors='ignore') as f:
        for line in f:
            if line.lstrip().startswith('FileIoCreate,') and '28976)' in line.split(',')[2]:
                paths[line.split('"')[1]]+=1
    print('FileIoCreate',paths.total(),paths.most_common(5))
    (D/'paths.log').write_text(f'FileIoCreate {paths.total()}\n'+'\n'.join(f'{n} {name}' for name,n in paths.most_common(16)),'utf8')
def original():
    source=pathlib.Path.home()/'.fastctx/jobs/j-1t6iti/output.log'
    if source.is_file():shutil.copyfile(source,D/'oldprod.log')
    rows=[json.loads(line) for f in (root/'runtime').glob('watcher.log*') for line in f.read_text('utf8',errors='ignore').splitlines() if 'w8:p14W' in line and '"pane":"w8:p14W"' in line]
    rows.sort(key=lambda x:x['time'])
    with (D/'p14W.jsonl').open('w',encoding='utf8') as f:
        for r in rows:
            if r['event'] in ['parked','deferred','crossed-above']:
                print(json.dumps(r,ensure_ascii=False),file=f)
    print('p14W',len(rows),[(r['time'],r.get('reason'),r.get('attempt')) for r in rows if r['event']=='deferred'][-4:])
def lab_status():
    for lab in D.glob('*/lab.json'):
        info=json.loads(lab.read_text('utf8'))
        assert info['session'].startswith('park-matrix-')
        log=pathlib.Path(info['run'])/'watcher.log'
        if not log.exists():continue
        rows=list(map(json.loads,log.read_text('utf8').splitlines()))
        print(lab.parent.name,info['session'],collections.Counter(r['event'] for r in rows if r['event'] in ['parked','crossed-above','parent-exited','reconcile-error','handoff-recovered']))
    print('live tests',[(p.pid,p.info['name']) for p in psutil.process_iter(['name','cmdline']) if p.info['name']=='herdr.exe' and any('park-matrix-' in k for k in (p.info['cmdline'] or []))])
if __name__=='__main__':
    diffstat();trace();original();lab_status()
