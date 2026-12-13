import assert from 'node:assert/strict';
export function testDatabasePort(fallback=54329){
 const value=process.env.ZENTRA_TEST_DATABASE_PORT;if(value===undefined)return fallback;
 assert.equal(process.env.ZENTRA_INTEGRATION_TEST,'true');assert.match(value,/^[1-9][0-9]{3,4}$/);
 const port=Number(value);assert.ok(port>1023&&port<=65535&&port!==54329&&port!==5432,'Explicit synthetic port must avoid original and standard PostgreSQL ports');return port;
}
