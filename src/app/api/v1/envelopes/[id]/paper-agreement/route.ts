import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authenticateApiKey } from "@/lib/apiAuth";
import { prisma } from "@/lib/prisma";

const headers = { "cache-control": "no-store" };

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const key = await authenticateApiKey(request.headers.get("authorization"));
  if (!key) return NextResponse.json({ error: "Unauthorised" }, { status: 401, headers });
  const input = z.object({ tenancyId: z.string().min(1).max(160), purpose: z.literal("CANCEL_DRAFT").optional() }).strict().safeParse(await request.json().catch(() => null));
  if (!input.success) return NextResponse.json({ error: "Invalid tenancy reference." }, { status: 400, headers });
  const { id } = await params;
  const result = await prisma.$transaction(async tx => {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Envelope" WHERE "id" = ${id} AND "orgId" = ${key.orgId} AND "externalSystem" = 'stor24' AND "externalReference" = ${input.data.tenancyId} AND "deletedAt" IS NULL FOR UPDATE`;
    if (rows.length !== 1) return "NOT_FOUND";
    const envelope = await tx.envelope.findUniqueOrThrow({ where: { id }, select: { status: true, signedKey: true, signers: { where: { OR: [{ status: "SIGNED" }, { signedAt: { not: null } }] }, select: { id: true } } } });
    if (envelope.signedKey || envelope.signers.length || !["SENT", "PARTIALLY_SIGNED", "EXPIRED", "DECLINED", "VOIDED"].includes(envelope.status)) return "CONFLICT";
    if (envelope.status !== "VOIDED") {
      await tx.envelope.update({ where: { id }, data: { status: "VOIDED" } });
      await tx.auditEvent.create({ data: { envelopeId: id, eventType: input.data.purpose === "CANCEL_DRAFT" ? "voided_for_abandoned_stor24_draft" : "voided_for_signed_paper_agreement", metadata: { source: "stor24", tenancyId: input.data.tenancyId } } });
    }
    return "VOIDED";
  });
  if (result === "NOT_FOUND") return NextResponse.json({ error: "Envelope not found." }, { status: 404, headers });
  if (result !== "VOIDED") return NextResponse.json({ error: "This envelope has a signature or needs review." }, { status: 409, headers });
  return NextResponse.json({ envelopeId: id, status: result }, { headers });
}
