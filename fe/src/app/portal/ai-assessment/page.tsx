import { requirePortalSession } from "@/lib/portal/server";
import PortalShell from "../portal-shell";
import AiAssessmentClient from "./ai-assessment-client";

export const metadata = { title: "AI Risk Assessment | DroneOps Intelligence" };

export default async function AiAssessmentPage({ searchParams }: { searchParams: Promise<{ missionId?: string; updateRequestId?: string }> }) {
  const session = await requirePortalSession();
  const query = await searchParams;
  return <PortalShell account={session.account}><AiAssessmentClient key={JSON.stringify(query)} role={session.account.role} actorId={session.account.id} initialMission={query.missionId ?? ""} initialProposal={query.updateRequestId ?? ""} /></PortalShell>;
}
