import {createHash} from 'node:crypto';
import {logWrites} from './src/pages/log-writes.js';

// Compose the section at build time, before the browser caches its hashed URL.
export function serverSection(assets){
  const server=assets.find(a=>a.name==='server.js');
  const footer=`\n((script,serverPage,logWrites)=>{const ui=script.shared;script.mount=()=>{const root=serverPage();logWrites(root,ui);return root}})(document.currentScript,document.currentScript.mount,${logWrites.toString().replaceAll('\r\n','\n')});\n`;
  const hash=createHash('sha256').update(server.body+footer).digest('hex').slice(0,20);
  return `const server=assets.find(a=>a.name==='server.js');\nserver.body+=${JSON.stringify(footer)};\nserver.hash='${hash}';\n`;
}
