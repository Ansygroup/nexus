const { execFileSync } = require('child_process');
const o = JSON.parse(execFileSync('node', [__dirname + '/bin/wc.js', 'a b  c']).toString());
if (o.words !== 3 || o.chars !== 6) { console.error('FAIL', o); process.exit(1); }
console.log('ok');
