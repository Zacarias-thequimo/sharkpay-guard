import { NextResponse } from "next/server";
import { publicState } from "@/lib/store";
import { CATALOG } from "@/lib/catalog";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json({ ...publicState(), catalog: CATALOG });
}
