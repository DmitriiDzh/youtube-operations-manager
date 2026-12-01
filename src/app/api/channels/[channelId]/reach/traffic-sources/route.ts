import { getServerSession } from "next-auth";
import { NextResponse } from "next/server";
import { authOptions } from "@/lib/auth";
import { createReachReportsCore } from "@/lib/reach-reports";
import { DomainError } from "@/lib/reach-reports/contracts";
import { getVideoMetadataErrorStatus } from "@/app/api/video-metadata/error-status";

const core = createReachReportsCore();

// BL-282 (PRD-REQ-0212, ANALYTICS_BY_FORMAT_PLAN.md §4 stage 2) -- traffic sources per content format for the Analytics page: the
// stored Reporting API traffic-source rows (BL-181, `getReportingTrafficSources`, the same read as agent_get_reporting_traffic_sources)
// split by each video's stored format. A LOCAL read only: no Google call. Never gated by src/proxy.ts's mutation check (GET).
export async function GET(request: Request, { params }: { params: Promise<{ channelId: string }> }) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const { channelId } = await params;
    const url = new URL(request.url);
    const result = await core.getReportingTrafficSources({
      credentialRef: { userId: session.user.id },
      channelId,
      startDate: url.searchParams.get("startDate"),
      endDate: url.searchParams.get("endDate"),
    });
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof DomainError) {
      return NextResponse.json(
        { error: error.code, message: error.message, details: error.details },
        { status: getVideoMetadataErrorStatus(error.code) }
      );
    }
    return NextResponse.json(
      { error: "internal_error", message: error instanceof Error ? error.message : "Unknown error" },
      { status: 500 }
    );
  }
}
