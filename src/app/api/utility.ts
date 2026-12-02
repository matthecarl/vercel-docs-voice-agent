import { Client } from "@elastic/elasticsearch"
import type { estypes } from "@elastic/elasticsearch"
import { NextRequest, NextResponse } from "next/server"

interface SearchDocument {
    id?: string
    usCongressBioId?: string
    title?: string
    body?: string
    body_content?: string
    url?: string
    additional_urls?: string[]
    profileText?: string
    bioDisplayName?: string
    givenName?: string
    middleName?: string
    familyName?: string
}

type SearchResult = estypes.SearchResponse<SearchDocument>

function extractBodyContentAndUrls(data: SearchResult, preferProfileText = false) {
    const regexToRemove =
        /Skip to Content\s*An official website of the United States government\s*Here’s how you know\s*The \.gov means it’s official\..*?Talk to the Veterans Crisis Line now\s*/gs

    return data.hits.hits.map((hit) => {
        const source = hit._source ?? {}
        const fragments = Object.values(hit.highlight ?? {}).flat()
        const content = preferProfileText && source.profileText?.trim()
            ? source.profileText
            : fragments.length
                ? fragments.join("\n\n")
                : (source.body_content ?? source.body ?? source.profileText ?? "")
        return {
            source_id: source.id ?? hit._id ?? null,
            ...(source.usCongressBioId ? { bioguide_id: source.usCongressBioId } : {}),
            title:
                source.title ??
                source.bioDisplayName ??
                [source.givenName, source.middleName, source.familyName].filter(Boolean).join(" "),
            body_content: content.replace(regexToRemove, "").trim().slice(0, 12000),
            url: source.url ?? source.additional_urls?.[0] ?? null,
            additional_urls: source.additional_urls ?? [],
        }
    })
}

function extractBioGuideResults(data: SearchResult) {
    // A search highlight can include one office while omitting later terms.
    return extractBodyContentAndUrls(data, true).flatMap((hit) => {
        const bioGuideId = typeof hit.bioguide_id === "string" ? hit.bioguide_id.trim() : ""
        if (!/^[A-Za-z][0-9]{6}$/.test(bioGuideId)) return []

        // The indexed member ID identifies the official record. Build the
        // citation from that ID so an indexed URL cannot redirect reviewers.
        const id = bioGuideId.toUpperCase()
        const url = `https://bioguide.congress.gov/search/bio/${id}`
        return [{ ...hit, bioguide_id: id, url, additional_urls: [url] }]
    })
}

let esClient: Client | undefined

function getSearchClient() {
    if (!esClient) {
        const node = process.env.ELASTICSEARCH_CAPSTONE_URL
        const apiKey = process.env.ELASTICSEARCH_CAPSTONE_API_KEY
        if (!node || !apiKey) throw new Error("Elasticsearch search is not configured")
        esClient = new Client({
            node,
            auth: { apiKey },
            requestTimeout: 20000,
            maxRetries: 0,
        })
    }
    return esClient
}

interface SearchOptions {
    index: string
    semanticField: string
    lexicalFields?: string[]
    nameFields?: string[]
    nameLookupQuery?: (query: string) => string
    size?: number
    requestTimeout?: number
}

// Query the public semantic_text interface, rather than its internal nested vector paths.
async function searchDocuments(
    query: string,
    { index, semanticField, lexicalFields, nameFields, nameLookupQuery, size = 3, requestTimeout }: SearchOptions,
) {
    const transportOptions = requestTimeout === undefined ? undefined : { requestTimeout }
    const sourceFields = [
        "id",
        "usCongressBioId",
        "title",
        "body",
        "body_content",
        "url",
        "additional_urls",
        "profileText",
        "bioDisplayName",
        "givenName",
        "middleName",
        "familyName",
    ]
    if (nameFields?.length) {
        // Prefer a person whose own name matches every term over biographies
        // that merely mention that person. Broader questions retain hybrid search.
        const nameMatches = await getSearchClient().search<SearchDocument>(
            {
                index,
                size,
                _source: sourceFields,
                query: {
                    multi_match: {
                        query: nameLookupQuery?.(query) ?? query,
                        fields: nameFields,
                        type: "cross_fields",
                        operator: "and",
                    },
                },
            },
            transportOptions,
        )
        if (nameMatches.hits.hits.length || nameMatches.timed_out || nameMatches._shards.failed) return nameMatches
    }
    const semantic = {
        standard: { query: { semantic: { field: semanticField, query } } },
    }
    const retriever = lexicalFields?.length
        ? {
              rrf: {
                  retrievers: [
                      {
                          standard: {
                              query: { multi_match: { query, fields: lexicalFields } },
                          },
                      },
                      semantic,
                  ],
                  rank_window_size: 10,
                  rank_constant: 1,
              },
          }
        : semantic
    return getSearchClient().search<SearchDocument>(
        {
            index,
            size,
            retriever,
            _source: sourceFields,
            highlight: {
                fields: { [semanticField]: { number_of_fragments: 2, order: "score" } },
            },
        },
        transportOptions,
    )
}

const searchLabs = { index: "search-labs-blogs", semanticField: "body_semantic" }

// Built by scripts/vercel-docs-index.mjs: one doc per page (_id is the URL), pre-chunked content_semantic.
const vercelDocsSearch: SearchOptions = {
    index: "vercel-docs",
    semanticField: "content_semantic",
    lexicalFields: ["title^3", "description^2", "content"],
}

function bioGuideNameLookup(query: string): string {
    // Give the strict name lookup a clean phrase from a voice question. When
    // there are multiple plausible names, leave the question intact for RRF.
    const names = query
        .replace(/\b(?:U\.S\.\s+)?(?:Senator|Representative|President|Sen\.|Rep\.)\s+/g, "")
        .match(/(?<![\p{L}\p{M}])(?:[\p{Lu}\p{Lt}][\p{L}\p{M}'’-]*\.?\s+){1,4}[\p{Lu}\p{Lt}][\p{L}\p{M}'’-]*\.?(?![\p{L}\p{M}])/gu)
    return names?.length === 1 ? names[0] : query
}

// Keep voice lookup and durable handoff on the same congressional corpus and retrieval strategy.
const bioGuideSearch: SearchOptions = {
    index: "person",
    semanticField: "profileText_semantic",
    nameLookupQuery: bioGuideNameLookup,
    nameFields: [
        "givenName",
        "middleName",
        "familyName",
        "unaccentedGivenName",
        "unaccentedMiddleName",
        "unaccentedFamilyName",
        "bioDisplayName",
    ],
    lexicalFields: [
        "familyName",
        "givenName",
        "unaccentedMiddleName",
        "unaccentedGivenName",
        "unaccentedFamilyName",
        "relationship.relatedTo.unaccentedGivenName",
        "relationship.relatedTo.unaccentedFamilyName",
        "bioDisplayName",
        "profileText",
    ],
}

async function handleSearch(
    request: NextRequest,
    options: SearchOptions,
    extractResults = extractBodyContentAndUrls,
) {
    const query = request.nextUrl.searchParams.get("q")?.trim()
    if (!query || query.length > 2000) {
        return NextResponse.json({ error: "Provide a search query between 1 and 2000 characters." }, { status: 400 })
    }
    try {
        const result = await searchDocuments(query, options)
        if (result.timed_out || result._shards.failed) {
            return NextResponse.json({ error: "Search could not complete. Please try again." }, { status: 503 })
        }
        return NextResponse.json(
            { results: extractResults(result) },
            { headers: { "Cache-Control": "no-store" } },
        )
    } catch (error) {
        // Do not log the client error object: it can contain authorization headers.
        console.error(`Search unavailable for ${options.index}:`, error instanceof Error ? error.name : "UnknownError")
        return NextResponse.json({ error: "Search is temporarily unavailable. Please try again." }, { status: 503 })
    }
}

export type { SearchResult }
export { handleSearch, searchDocuments, searchLabs, vercelDocsSearch, bioGuideSearch, extractBioGuideResults, extractBodyContentAndUrls }
