import { Client, errors, type estypes } from "@elastic/elasticsearch"

/** The deployment environment stored on every analytics document. */
export const environment = () => process.env.VERCEL_ENV || "development"

const clients = new Map<number, Client>()

/** The capstone cluster client for one request timeout, or undefined when the cluster is not configured. */
export function capstoneClient(requestTimeout: number): Client | undefined {
    const node = process.env.ELASTICSEARCH_CAPSTONE_URL
    const apiKey = process.env.ELASTICSEARCH_CAPSTONE_API_KEY
    if (!node || !apiKey) return undefined
    let client = clients.get(requestTimeout)
    if (!client) clients.set(requestTimeout, client = new Client({ node, auth: { apiKey }, requestTimeout, maxRetries: 0 }))
    return client
}

/** Creates a strict single-shard index the first time it is awaited; a failed attempt is retried on the next call. */
export function indexCreator(index: string, properties: Record<string, estypes.MappingProperty>) {
    let ready: Promise<void> | undefined
    return (es: Client) => {
        ready ??= es.indices.create({
            index,
            settings: { number_of_shards: 1 },
            mappings: { dynamic: "strict", properties },
        }).then(() => undefined).catch((error: unknown) => {
            if (error instanceof errors.ResponseError && error.body?.error?.type === "resource_already_exists_exception") return
            // A key that can write but not create indices can still use a pre-created index.
            if (error instanceof errors.ResponseError && error.statusCode === 403) {
                console.warn(`[elasticsearch] creating ${index} is not permitted; writing to the existing index`)
                return
            }
            ready = undefined
            throw error
        })
        return ready
    }
}
