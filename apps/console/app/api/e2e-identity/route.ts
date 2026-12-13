// This route is generated at build time, so an older frontend cannot claim a new run's identity.
export const dynamic='force-static';
export function GET(){
 const runId=process.env.NEXT_PUBLIC_ZENTRA_BUILD_RUN_ID;
 if(!runId)return Response.json({message:'Not found'},{status:404});
 return Response.json({app:'zentra-console',runId,apiBase:process.env.NEXT_PUBLIC_API_URL,sourceDigest:process.env.NEXT_PUBLIC_ZENTRA_SOURCE_DIGEST});
}
