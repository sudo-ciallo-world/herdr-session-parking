import json,sys
from focusflow_web import sg_core_client,warmup
d=json.load(open(sys.argv[1],encoding='utf8'))
c=sg_core_client.Client(None)
c.online=True
c.seq=d['seq']
c.sessions={x['id']:x for x in d['sessions']}
c.pending={x['conversationId']:x for x in d['pending']}
row=warmup.next_pending_row({'queue':c.sidebar('test','test',{})['rows']})
assert row['agentBackground'] and row['agentFocus']['enabled']
print(json.dumps(row['agentFocus']['target']))
