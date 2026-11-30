import { describe,expect,test } from 'bun:test';
import { isCanonicalOrder } from '@omnihub/canonical-ir';
import { parseMeliOrderToCanonical } from '../src/mercadolivre/parser';
import { MeliClient } from '../src/mercadolivre/client';
import { emitCanonicalOrderToLegacyErp,decodeLegacyErpOrder,hashLegacyErpOrder } from '../src/erp/emitter';
import { createMockErp } from '../../../apps/mock-erp/src/app';
import legacy from './fixtures/meli-order-legacy.json';
const context={canonicalOrderId:'019a0000-0000-7000-8000-000000000001',expectedSellerId:'900000001',skuMappings:[{itemId:'MLB1234567890',sku:'SKU-FONTE-600W'}]};
function raw(){return {...structuredClone(legacy),tags:['no_shipping','test_order'],buyer:{id:900000002,first_name:'Comprador',last_name:'Teste',billing_info:{id:'123'}},shipping:{id:null}};}
function parsed(){return parseMeliOrderToCanonical({order:raw(),personalDataPolicy:'ALLOW_RESTRICTED',enrichmentDiagnostics:{billingInfoError:{httpStatus:403,logicalEndpoint:'/orders/billing-info/MLB/:id',causes:[]}}},context);}
describe('explicit restricted-data and arranged-delivery contracts',()=>{
 test('preserves null PII and explicit reason without a fabricated address',()=>{const o=parsed();expect(o.customer.documentNumber).toBeNull();expect(o.customer.email).toBeNull();expect(o.customer.unavailableData).toEqual({documentNumber:'ACCESS_DENIED',email:'NOT_PROVIDED'});expect(o.shippingAddress).toEqual({kind:'ARRANGED',reason:'NO_SHIPPING'});expect(isCanonicalOrder(o)).toBe(true);});
 test('strict policy still rejects incomplete data; missing delivery is never silently arranged',()=>{expect(()=>parseMeliOrderToCanonical({order:raw()},context)).toThrow();expect(()=>parseMeliOrderToCanonical({order:{...raw(),tags:['test_order']},personalDataPolicy:'ALLOW_RESTRICTED'},context)).toThrow();});
 test('null PII requires reasons and reasons cannot mask actual values',()=>{const o=parsed();expect(isCanonicalOrder({...o,customer:{...o.customer,unavailableData:undefined}})).toBe(false);expect(isCanonicalOrder({...o,customer:{...o.customer,documentNumber:'12345678901'}})).toBe(false);});
 test('legacy ERP accepts explicit restricted contract and rejects unexplained nulls',()=>{const p=emitCanonicalOrderToLegacyErp(parsed());expect(p.documento_cliente).toBeNull();expect(p.cep_entrega).toBeNull();expect(p.modalidade_entrega).toBe('COMBINADA');expect(()=>decodeLegacyErpOrder({...p,dados_indisponiveis:undefined})).toThrow();expect(()=>decodeLegacyErpOrder({...p,modalidade_entrega:undefined})).toThrow();expect(hashLegacyErpOrder(p)).toBe(hashLegacyErpOrder(JSON.parse(JSON.stringify(p))));});
 test('complete legacy payload does not acquire new keys or change meaning',()=>{const o=parseMeliOrderToCanonical({order:legacy},context),p=emitCanonicalOrderToLegacyErp(o);expect(p.documento_cliente).toBe('12345678901');expect('modalidade_entrega' in p).toBe(false);expect('dados_indisponiveis' in p).toBe(false);});
 test('mock ERP confirms once and deducts stock only once for restricted order',async()=>{
   const token='restricted-data-test-admin-token-123456';
   const app=createMockErp({adminToken:token,webhookSecret:token,hubWebhookUrl:'http://localhost/no-callback',warehouse:new Map([['SKU-FONTE-600W',5]]),chaos:{minMs:0,maxMs:0,failureRate:0}});
   const p=emitCanonicalOrderToLegacyErp(parsed());
   const send=()=>app.handle(new Request('http://localhost/api/legacy/orders',{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify(p)}));
   expect((await send()).status).toBe(200);
   const duplicate=await (await send()).json() as {duplicate:boolean};expect(duplicate.duplicate).toBe(true);
   const inv=await (await app.handle(new Request('http://localhost/api/v1/erp/inventory',{headers:{Authorization:`Bearer ${token}`}}))).json() as {warehouse:Record<string,number>};
   expect(inv.warehouse['SKU-FONTE-600W']).toBe(3);
 });
 test('client opt-in tolerates only billing access denial, preserves diagnostics; strict client fails',async()=>{const config={clientId:'123456',clientSecret:'restricted-data-test-secret',expectedSellerId:'900000001',initialTokens:{accessToken:'fake-access',refreshToken:'fake-refresh',userId:'900000001',expiresAt:Date.now()+3600000},transport:async(r:Request)=>r.url.includes('/billing-info/')?Response.json({error:'forbidden',message:'PolicyAgent'},{status:403}):Response.json(raw())};const input=await new MeliClient({...config,allowRestrictedOrderData:true}).loadOrderInput(String(legacy.id));expect(input.personalDataPolicy).toBe('ALLOW_RESTRICTED');expect(input.enrichmentDiagnostics?.billingInfoError?.httpStatus).toBe(403);expect(()=>parseMeliOrderToCanonical(input,context)).not.toThrow();await expect(new MeliClient(config).loadOrderInput(String(legacy.id))).rejects.toMatchObject({code:'MELI_HTTP_ERROR'});});
});
