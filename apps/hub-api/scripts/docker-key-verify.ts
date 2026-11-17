import { resolve } from 'node:path';
if (!process.argv.includes('--synthetic-demo')) throw new Error('Explicit synthetic verification required.');
const root=resolve(import.meta.dir,'../../..'), file=resolve(root,'output/task-015/private/cipher-check.json');
const opening=process.argv.includes('--open');
const code=`import {CredentialCipher} from './apps/hub-api/src/services/credential-cipher';import {createHash} from 'node:crypto';const path=process.env.CONNECTION_KEYRING_FILE;const cipher=await CredentialCipher.fromFile(path);const scope={workspaceId:'synthetic',connectionId:'synthetic',appId:'task015',purpose:'persistence-check'};const keyDigest=createHash('sha256').update(new Uint8Array(await Bun.file(path).arrayBuffer())).digest('hex');${opening?"const envelope=await Bun.stdin.text();const value=cipher.open(envelope,scope);console.log(JSON.stringify({decrypted:JSON.stringify(value)===JSON.stringify({synthetic:true}),keyDigest}));":"console.log(JSON.stringify({envelope:cipher.seal({synthetic:true},scope),keyDigest}));"}`;
const child=Bun.spawn(['docker','compose','--env-file','docker/.env.docker','-f','docker/compose.integrated.yml','exec','-T','app','bun','-e',code],{cwd:root,stdout:'pipe',stderr:'pipe',stdin:'pipe'});
const before=opening?await Bun.file(file).json() as {envelope:string;keyDigest:string}:undefined;
if(before)child.stdin.write(before.envelope);child.stdin.end();
const [text,exit]=await Promise.all([new Response(child.stdout).text(),child.exited]);if(exit!==0)throw new Error('Container key verification failed');
const result=JSON.parse(text) as {envelope?:string;decrypted?:boolean;keyDigest:string};
if(opening){if(!result.decrypted||result.keyDigest!==before!.keyDigest)throw new Error('Recreated app key changed');await Bun.write(resolve(root,'output/task-015/dev/key-persistence.json'),JSON.stringify({passed:true,decrypted:true,keyDigest:result.keyDigest},null,2));}
else await Bun.write(file,JSON.stringify(result));
console.log(JSON.stringify({phase:opening?'open':'seal',passed:true,keyDigest:result.keyDigest}));
