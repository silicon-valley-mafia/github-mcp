import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {pcTransport} from '../pc-transport.mjs';
import {connectPC} from '../pc-connector.mjs';

// Real upgrade and unfragmented short fixture messages. No external service.
test('pc-ws native: bearer upgrade, register then push/reply',{
  skip:typeof globalThis.WebSocket!=='function'&&'no native WebSocket',timeout:15000
},async t=>{
  const server=http.createServer(),token='w'.repeat(40),frames=[];
  let peer,resolve,reject;
  const result=new Promise((yes,no)=>{resolve=yes;reject=no;});
  const deadline=setTimeout(()=>reject(Error('missing reply')),10000);
  t.after(()=>{clearTimeout(deadline);peer?.destroy();server.close();});
  server.on('upgrade',(req,socket)=>{
    peer=socket;socket.on('error',reject);
    if(req.url!=='/pc/connect'||req.headers.authorization!=='Bearer '+token||req.headers['x-pc-connection-id']!=='native') {
      socket.destroy();reject(Error('missing authenticated upgrade'));return;
    }
    const accept=createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const push=m=>{
      const b=Buffer.from(JSON.stringify(m));
      socket.write(Buffer.concat([Buffer.from(b.length<126?[129,b.length]:[129,126,b.length>>8,b.length&255]),b]));
    };
    let buf=Buffer.alloc(0);
    socket.on('data',chunk=>{
      buf=Buffer.concat([buf,chunk]);
      try {
        while(buf.length>=2){
          if(buf[0]===136){socket.end(Buffer.from([136,0]));return;}
          assert.equal(buf[0],129);assert.ok(buf[1]&128);
          let n=buf[1]&127,offset=2;
          if(n===126){if(buf.length<4)return;n=buf.readUInt16BE(2);offset=4;}
          if(buf.length<offset+4+n)return;
          const bytes=buf.subarray(offset+4,offset+4+n);
          for(let i=0;i<n;i++)bytes[i]^=buf[offset+i%4];
          const m=JSON.parse(bytes.toString());buf=buf.subarray(offset+4+n);frames.push(m);
          if(frames.length===1){assert.equal(m.type,'register');push({...m,type:'registered'});
            push({...m,type:'call',call_id:'test',request:{jsonrpc:'2.0',id:42,method:'ping'}});
          } else if(m.type==='reply')resolve(m);
        }
      } catch(e){reject(e);}
    });
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const transport=pcTransport({MCP_PC_TRANSPORT:'ws',MCP_PC_TOKEN:token,MCP_PC_CONNECTION_ID:'native',
    MCP_PC_URL:'http://127.0.0.1:'+server.address().port});
  const c=connectPC({transport,execute:async r=>({jsonrpc:'2.0',id:r.id,result:{}})});
  try {const answer=await Promise.race([result,c.done]);assert.equal(answer.response.id,42);assert.equal(answer.call_id,'test');}
  finally {await c.stop();}
});
