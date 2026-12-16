import { redirect } from 'next/navigation';

export default async function TeamAgentsPage({ searchParams: queryParams }: { searchParams: Promise<{ agentId?: string; teamId?: string }> }) {
  const searchParams = await queryParams;
  const query = new URLSearchParams({ scope: 'team' });
  if (/^\d+$/.test(searchParams.agentId ?? '')) query.set('agentId', searchParams.agentId!);
  if (/^\d+$/.test(searchParams.teamId ?? '')) query.set('teamId', searchParams.teamId!);
  redirect(`/agents?${query}`);
}
