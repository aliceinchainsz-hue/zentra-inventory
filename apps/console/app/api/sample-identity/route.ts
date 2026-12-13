// Captured at build time: a previous bundle cannot claim a new synthetic build identity.
export const dynamic = 'force-static';
export function GET() {
 const environmentId = process.env.NEXT_PUBLIC_ZENTRA_SAMPLE_ENVIRONMENT_ID;
 const buildRunId = process.env.NEXT_PUBLIC_ZENTRA_SAMPLE_BUILD_RUN_ID;
 if (!environmentId || !buildRunId) return Response.json({ message: 'Not found' }, { status: 404 });
 return Response.json({ app: 'zentra-console', scope: 'isolated-synthetic', environmentId, buildRunId, apiBase: process.env.NEXT_PUBLIC_API_URL, sourceDigest: process.env.NEXT_PUBLIC_ZENTRA_SOURCE_DIGEST });
}
