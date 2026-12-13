import test from 'node:test';
import assert from 'node:assert/strict';
import { configuredIntegration, IntegrationOwnershipError } from '../src/company-integration.js';
import { ZENTRA_COMPANY_ID } from '../src/company-boundary.js';

test('integration seller identity stays numeric and cannot act as a cache-prefix wildcard',()=>{
  const previous=process.env.TRENDYOL_COMPANY_ID;delete process.env.TRENDYOL_COMPANY_ID;
  try {
    assert.deepEqual(configuredIntegration('123','stage'),{companyId:ZENTRA_COMPANY_ID,sellerId:'123',environment:'stage'});
    for(const seller of ['123%','123_','0123',' 123','123 ','','1:2','1/2','123\n'])assert.throws(()=>configuredIntegration(seller,'stage'),IntegrationOwnershipError);
    process.env.TRENDYOL_COMPANY_ID='invalid';assert.throws(()=>configuredIntegration('123','stage'),IntegrationOwnershipError);
  } finally {if(previous===undefined)delete process.env.TRENDYOL_COMPANY_ID;else process.env.TRENDYOL_COMPANY_ID=previous;}
});
