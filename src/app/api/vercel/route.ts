import { NextRequest } from "next/server"
import { handleSearch, vercelDocsSearch } from "../utility"

export async function GET(request: NextRequest) {
    return handleSearch(request, vercelDocsSearch)
}
