#!/usr/bin/env node
// fx-wc: count words and chars of stdin or argv text. Prints JSON.
const text = process.argv.slice(2).join(' ') || require('fs').readFileSync(0, 'utf8');
const words = text.trim() ? text.trim().split(/\s+/).length : 0;
console.log(JSON.stringify({ words, chars: text.length }));
