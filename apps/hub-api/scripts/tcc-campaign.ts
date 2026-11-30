/** Operator-only reproducible campaign. Real DB/services, synthetic marketplace boundary.
 * No public route, no external marketplace writes, no truncation. */
import { mkdir } from 'node:fs/promises';
import { createDatabase, users, workspaces, connections, products, spokeMappings, pipelineJobs, canonicalOrders, erpAttempts, erpDispatches, inventoryLedger } from '@omnihub/database';
import { parseMeliOrderToCanonical, localMeliGateway, type SpokeGateway } from '@omnihub/marketplace-adapters';
import { eq, and } from 'drizzle-orm';
import legacy from '../../../packages/marketplace-adapters/tests/fixtures/meli-order-legacy.json';
import { CompilerPipeline } from '../src/pipeline/compiler-pipeline';
import { InventoryService } from '../src/services/inventory.service';
import { ErpDispatchService } from '../src/services/erp-dispatch.service';
import { ManagedMockErpPool } from '../src/services/managed-mock-erp.service';
import type { ErpTargetBinding } from '../src/config/runtime';

if (!process.argv.includes('--execute-local-campaign')) throw Error('Explicit operator flag required');
const output=process.env.TCC_CAMPAIGN_OUTPUT ?? '/tmp/tcc-campaign';
await mkdir(output,{recursive:true});
const {db,client}=createDatabase(process.env.DATABASE_URL,5);
const startedAt=new Date().toISOString();
const email=`tcc-campaign-${Date.now()}@example.invalid`,password=crypto.randomUUID()+crypto.randomUUID();
try {
 const [owner]=await db.insert(users).values({name:'Campanha TCC 40 pedidos',email,passwordHash:await Bun.password.hash(password)}).returning();
 const [workspace]=await db.insert(workspaces).values({ownerId:owner!.id,name:'Campanha TCC 40 pedidos'}).returning();
 const context={workspaceId:workspace!.id};
 await Bun.write(`${output}/account.private.json`,JSON.stringify({email,password,...context}));
 const targets:ErpTargetBinding[]=[];
 const pool=new ManagedMockErpPool(db,targets);
 const provisioned=await pool.provisionMockTemplate(context); const erpId=provisioned.destination.id;
 process.env.ERP_ALLOWED_ORIGINS=[process.env.ERP_ALLOWED_ORIGINS,targets[0]!.url].filter(Boolean).join(',');
 const [connection]=await db.insert(connections).values({...context,name:'TCC 40 - transporte experimental local',platform:'MERCADO_LIVRE',transportMode:'LOCAL_FIXTURE',externalAccountId:`local:tcc:${workspace!.id}`,state:'ACTIVE',credentialState:'NOT_CONNECTED'}).returning();
 // NOT_CONNECTED excludes this operator-controlled transport from the application's automatic worker.
 const worker={...context,connectionId:connection!.id,source:'MERCADO_LIVRE' as const,transportMode:'LOCAL_FIXTURE' as const,erpDestinationId:erpId};
 const inv=new InventoryService(db,context);
 const a=await inv.createProduct({sku:'SKU-FONTE-600W',title:'Campanha sintética TCC - fonte',basePriceCents:1999,initialStock:100,safetyStock:5,status:'ACTIVE'},owner!.id);
 const b=await inv.createProduct({sku:'SKU-ROLLBACK-CONTROLE',title:'Controle de rollback sem saldo',basePriceCents:1999,initialStock:0,safetyStock:0,status:'ACTIVE'},owner!.id);
 if(a.id>=b.id)throw Error('Rollback control must sort after stocked product');
 for(const [p,item] of [[a,'MLB1234567890'],[b,'MLB1234567891']] as const)await db.insert(spokeMappings).values({...context,connectionId:connection!.id,productId:p.id,marketplace:'MERCADO_LIVRE',externalItemId:item,syncEnabled:'Y'});
 async function catalog(){for(const p of [a,b])await pool.upsertErpCatalogItem(context,erpId,{sku:p.sku,title:p.title,basePriceCents:1999,warehouseStock:0});}
 await catalog();await pool.reconcileErp(context,erpId);
 let target=targets[0]!;
 async function erp(path:string,body?:unknown){const r=await target.transport!(new Request(target.url+path,{method:body?'POST':'GET',headers:{Authorization:`Bearer ${target.adminToken}`,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})}));if(!r.ok)throw Error(`ERP ${path}: ${r.status}`);return r.json();}
 await erp('/api/v1/erp/chaos-config',{minMs:250,maxMs:600,failureRate:0,sequence:Array.from({length:4},()=>[503,200]).flat()});
 const orders=new Map<string,typeof legacy>();
 const stockWrites:{item:string;quantity:number}[]=[];
 const local=localMeliGateway(connection!.id);
 const gateway:SpokeGateway={...local,externalAccountId:connection!.externalAccountId!,identifyNotification(raw){const v=raw as {orderId:string};return {source:'MERCADO_LIVRE',externalOrderId:v.orderId};},async loadOrder(id){const order=orders.get(id);if(!order)throw Error('Missing campaign fixture');const raw={order,simulation:{origin:'TCC_CAMPAIGN_LOCAL_V1'}};return {raw,parse:c=>parseMeliOrderToCanonical(raw,{canonicalOrderId:c.canonicalOrderId,expectedSellerId:'900000001',skuMappings:c.mappings.map(m=>({itemId:m.externalItemId,sku:m.sku,...(m.externalVariantId?{variationId:m.externalVariantId}:{})}))})};},async updateStock(m,q){stockWrites.push({item:m.externalItemId,quantity:q});}};
 const pipeline=new CompilerPipeline(db,gateway,new ErpDispatchService(db,worker,target),worker);
 const accepted:string[]=[];const cases:unknown[]=[];
 async function submit(kind:string,index:number,quantity=2){const id=String(2000000000000000+Date.now()+index);const raw=structuredClone(legacy);raw.id=Number(id);raw.date_created=new Date().toISOString();raw.order_items[0]!.quantity=quantity;raw.total_amount=Number((quantity*19.99).toFixed(2));if(kind==='INVALID_TOTAL')raw.total_amount=1;if(kind==='ROLLBACK'){const second=structuredClone(raw.order_items[0]!);second.item.id='MLB1234567891';second.quantity=1;raw.order_items[0]!.quantity=1;raw.order_items.push(second);raw.total_amount=39.98;}orders.set(id,raw);const job=await pipeline.enqueue({origin:'TCC_CAMPAIGN_LOCAL_V1',orderId:id,kind});await pipeline.runOnce();const [stored]=await db.select().from(pipelineJobs).where(eq(pipelineJobs.id,job.processingId));cases.push({kind,id,processingId:stored!.id,state:stored!.state,errorCode:stored!.errorCode,timings:stored!.timings});return {id,job:stored!};}
 for(let i=0;i<40;i++){const r=await submit('PAID',i);if(r.job.state!=='SUCCEEDED')throw Error(`Paid case ${i} failed: ${r.job.errorCode}`);accepted.push(r.id);console.log(JSON.stringify({progress:i+1,processingId:r.job.id}));}
 for(let i=0;i<5;i++){const duplicate=await pipeline.enqueue({origin:'TCC_CAMPAIGN_LOCAL_V1',orderId:accepted[i]!,kind:'PAID',redelivery:true});await pipeline.runOnce();const [j]=await db.select().from(pipelineJobs).where(eq(pipelineJobs.id,duplicate.processingId));cases.push({kind:'DUPLICATE',processingId:j!.id,state:j!.state,outcome:j!.outcome});if(j!.state!=='SUCCEEDED'||j!.outcome!=='DUPLICATE')throw Error('Dedup invariant failed');}
 for(let i=0;i<2;i++){const r=await submit('INVALID_TOTAL',100+i);if(r.job.state!=='FAILED'||r.job.errorCode!=='IR_SEMANTIC_VALIDATION_ERROR')throw Error('Invalid total was not rejected');}
 for(const [kind,index,quantity] of [['INSUFFICIENT',102,16],['ROLLBACK',103,2]] as const){const r=await submit(kind,index,quantity);if(r.job.state!=='FAILED'||r.job.errorCode!=='INSUFFICIENT_CANONICAL_STOCK')throw Error('Stock rejection failed');}
 const beforeRestart=await pool.getErpStatus(context,erpId);
 await pool.resetInstanceForTesting(erpId);target=targets[0]!;
 const afterRestart=await pool.getErpStatus(context,erpId);
 await catalog();const reconciliation=await pool.reconcileErp(context,erpId);
 const finalProducts=await db.select({id:products.id,sku:products.sku,currentStock:products.currentStock,reservedStock:products.reservedStock,safetyStock:products.safetyStock}).from(products).where(eq(products.workspaceId,context.workspaceId));
 const allOrders=await db.select({id:canonicalOrders.id,status:canonicalOrders.status,externalId:canonicalOrders.externalOrderId}).from(canonicalOrders).where(eq(canonicalOrders.workspaceId,context.workspaceId));
 const dispatches=await db.select({state:erpDispatches.state,attempts:erpDispatches.attempts}).from(erpDispatches).where(eq(erpDispatches.workspaceId,context.workspaceId));
 const attempts=await db.select({status:erpAttempts.httpStatus,durationMs:erpAttempts.durationMs,outcome:erpAttempts.outcome}).from(erpAttempts).where(eq(erpAttempts.workspaceId,context.workspaceId));
 const ledger=await db.select({productId:inventoryLedger.productId,reason:inventoryLedger.reason,delta:inventoryLedger.delta}).from(inventoryLedger).where(eq(inventoryLedger.workspaceId,context.workspaceId));
 if(allOrders.length!==40||allOrders.some(o=>o.status!=='INVOICED')||attempts.length!==44||attempts.filter(a=>a.status===503).length!==4||finalProducts.find(p=>p.sku===a.sku)!.currentStock!==20||finalProducts.some(p=>p.reservedStock!==0)||!reconciliation.status.coherent||ledger.filter(l=>l.reason==='SALE').length!==40||ledger.filter(l=>l.reason==='FULFILLMENT').length!==40||reconciliation.status.receiptsCount!==40||dispatches.some(d=>d.state!=='CONFIRMED'))throw Error('Final invariants failed');
 const report={startedAt,finishedAt:new Date().toISOString(),...context,connectionId:connection!.id,erpDestinationId:erpId,mode:'LOCAL_FIXTURE',transport:'in-process HTTP Request/Response to actual Mock ERP routes; PostgreSQL persistence',cases,finalProducts,allOrders,dispatches,attempts,ledger,stockWrites,beforeRestart,afterRestart,reconciliation};
 await Bun.write(`${output}/results.json`,JSON.stringify(report,null,2));
 console.log(JSON.stringify({complete:true,...context,accepted:allOrders.length,attempts:attempts.length,reconciliation:reconciliation.status}));
} finally {await client.end();}
