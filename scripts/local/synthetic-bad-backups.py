from pathlib import Path
import sys,zipfile,json
source=Path(sys.argv[1]);root=Path(sys.argv[2]);root.mkdir(exist_ok=False)
with zipfile.ZipFile(source) as original:
    entries={item.filename:original.read(item.filename) for item in original.infolist()}
for kind in ('manifest-tamper','database-tamper','path-traversal'):
    data=dict(entries)
    if kind=='manifest-tamper':
        m=json.loads(data['manifest.json']);m['version']='untrusted';data['manifest.json']=json.dumps(m).encode()
    elif kind=='database-tamper':
        b=bytearray(data['database.dump']);b[8]^=1;data['database.dump']=bytes(b)
    else:data['../outside.txt']=b'synthetic traversal probe'
    with zipfile.ZipFile(root/(kind+'.zip'),'w',zipfile.ZIP_DEFLATED) as output:
        for name,body in data.items():output.writestr(name,body)
