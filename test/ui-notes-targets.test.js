'use strict';
const assert=require('assert'), fs=require('fs'), path=require('path');
const views=fs.readFileSync(path.join(__dirname,'..','server','views','index.js'),'utf8');
const css=fs.readFileSync(path.join(__dirname,'..','public','css','domains.css'),'utf8');
assert.ok(views.includes("const tag = ending ? 'a' : 'div'"), 'ending rows are links');
assert.ok(views.includes("role=\"row\"${attrs}"), 'the whole row carries the link');
assert.ok(css.includes('.dm a.dm-tr {'), 'row links use the table colour');
assert.ok(css.includes('min-height: 44px;'), 'row links reach the touch minimum');
console.log('ui-notes-targets: Domains price rows pass');
