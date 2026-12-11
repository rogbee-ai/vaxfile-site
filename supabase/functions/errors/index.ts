export {}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-dashboard-key',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
}

function mapRangeToDateFrom(range: string): string {
  if (range === '24h') return '-1d'
  if (range === '7d') return '-7d'
  if (range === '30d') return '-30d'
  if (range === '3months') return '-90d'
  if (range === 'since_v2') return 'since_v2'
  return 'all'
}

function getDateFilterSql(dateFrom: string): string {
  if (dateFrom === 'all') return 'true'
  if (dateFrom === '-1d') return "timestamp >= now() - INTERVAL '1 day'"
  if (dateFrom === '-7d') return "timestamp >= now() - INTERVAL '7 day'"
  if (dateFrom === '-30d') return "timestamp >= now() - INTERVAL '30 day'"
  if (dateFrom === '-90d') return "timestamp >= now() - INTERVAL '90 day'"
  if (dateFrom === 'since_v2') return "timestamp >= toDateTime('2026-08-05 00:00:00')"
  return 'true'
}

function getApiUrl(): string {
  const projectId = Deno.env.get('POSTHOG_PROJECT_ID')
  if (!projectId) {
    throw new Error('Missing POSTHOG_PROJECT_ID')
  }
  return `https://eu.posthog.com/api/projects/${projectId}/query`
}

function getAuthToken(): string {
  const apiKey = Deno.env.get('POSTHOG_API_KEY')
  if (!apiKey) {
    throw new Error('Missing POSTHOG_API_KEY')
  }
  return apiKey
}

async function posthogQuery(
  url: string,
  token: string,
  query: Record<string, unknown>,
): Promise<unknown> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query }),
  })

  if (!response.ok) {
    const body = await response.text()
    throw new Error(`PostHog API error (${response.status}): ${body}`)
  }

  return response.json()
}

function readScalarFromResponse(payload: unknown): number {
  if (!payload || typeof payload !== 'object') return 0
  const results = (payload as { results?: unknown }).results
  if (Array.isArray(results)) {
    const first = results[0]
    // HogQL returns rows as arrays: results: [[1]]
    if (Array.isArray(first)) return Number(first[0]) || 0
    if (typeof first === 'number') return first
    if (first && typeof first === 'object' && 'count' in first) {
      return Number((first as { count: unknown }).count) || 0
    }
  }
  if ('result' in (payload as Record<string, unknown>)) {
    return Number((payload as Record<string, unknown>).result) || 0
  }
  return 0
}

function parseErrorTypes(payload: unknown): Array<{ name: string; count: number; isCrash?: boolean }> {
  if (!payload || typeof payload !== 'object') return []
  const results = (payload as { results?: unknown }).results
  if (!Array.isArray(results)) return []

  return results
    .map((row) => {
      // HogQL returns rows as arrays: [name, count]
      if (Array.isArray(row)) {
        return { name: String(row[0] ?? 'Unknown'), count: Number(row[1] ?? 0) || 0, isCrash: row.length > 2 ? Number(row[2]) === 1 : undefined }
      }
      if (!row || typeof row !== 'object') return null
      const r = row as Record<string, unknown>
      const name = String(r.name ?? r.exception_type ?? r['$exception_type'] ?? 'Unknown')
      const count = Number(r.count ?? r.value ?? 0) || 0
      return { name, count, isCrash: undefined }
    })
    .filter((row): row is { name: string; count: number; isCrash?: boolean } => row !== null)
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  const expected = Deno.env.get('DASHBOARD_PASSWORD')
  if (!expected || req.headers.get('x-dashboard-key') !== expected) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
  }

  try {
    const requestUrl = new URL(req.url)
    const platform = requestUrl.searchParams.get('platform') ?? 'all'
    const platformFilter = platform !== 'all'
      ? `AND JSONExtractString(properties, 'platform') = '${platform}'`
      : ''
    const range = requestUrl.searchParams.get('range') ?? 'all'
    const normalizedRange = ['24h', '7d', '30d', '3months', 'since_v2', 'all'].includes(range) ? range : 'all'
    const dateFrom = mapRangeToDateFrom(normalizedRange)
    const dateFilterSql = getDateFilterSql(dateFrom)

    const apiUrl = getApiUrl()
    const token = getAuthToken()

    const totalErrorsQuery = {
      kind: 'HogQLQuery',
      query: `
        SELECT count()
        FROM events
        WHERE (event = '$exception' OR event = 'app_error')
          AND (${dateFilterSql})
          ${platformFilter}
      `,
    }

    const totalCrashesQuery = {
      kind: 'HogQLQuery',
      query: `
        SELECT count()
        FROM events
        WHERE event = '$exception'
          AND (${dateFilterSql})
          ${platformFilter}
      `,
    }

    const buildErrorTypesQuery = (exceptionLabel: string, withCrashFlag = false) => ({
      kind: 'HogQLQuery',
      query: `
        SELECT
          multiIf(
            event = '$exception', ${exceptionLabel},
            coalesce(nullIf(properties.error_type, ''), 'app_error')
          ) AS name,
          count() AS count${withCrashFlag ? ",\n          max(if(event = '$exception', 1, 0)) AS is_crash" : ''}
        FROM events
        WHERE (event = '$exception' OR event = 'app_error')
          AND (${dateFilterSql})
          ${platformFilter}
        GROUP BY name
        ORDER BY count DESC
        LIMIT 10
      `,
    })

    // Plain label (known to work), and a richer one built from $exception_list (type: message).
    const plainLabel = "coalesce(nullIf(properties.$exception_type, ''), '$exception')"
    const richLabel = `coalesce(
      nullIf(concat(
        JSONExtractString(properties, '$exception_list', 1, 'type'),
        ': ',
        substring(JSONExtractString(properties, '$exception_list', 1, 'value'), 1, 120)
      ), ': '),
      ${plainLabel}
    )`

    const [totalErrorsRaw, totalCrashesRaw] = await Promise.all([
      posthogQuery(apiUrl, token, totalErrorsQuery),
      posthogQuery(apiUrl, token, totalCrashesQuery),
    ])

    let errorTypesRaw: unknown
    let labelQueryError: string | null = null
    try {
      errorTypesRaw = await posthogQuery(apiUrl, token, buildErrorTypesQuery(richLabel, true))
    } catch (e) {
      labelQueryError = e instanceof Error ? e.message : String(e)
      errorTypesRaw = await posthogQuery(apiUrl, token, buildErrorTypesQuery(plainLabel))
    }

    const totalErrors = readScalarFromResponse(totalErrorsRaw)
    const totalCrashes = readScalarFromResponse(totalCrashesRaw)
    const errorTypes = parseErrorTypes(errorTypesRaw)

    return new Response(
      JSON.stringify({
        totalErrors,
        totalCrashes,
        errorTypes,
        ...(requestUrl.searchParams.get('debug') === '1' ? { labelQueryError } : {}),
      }),
      {
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json',
        },
      },
    )
  } catch (error) {
    return new Response(
      JSON.stringify({
        error: error instanceof Error ? error.message : 'Internal Server Error',
      }),
      {
        status: 500,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json',
        },
      },
    )
  }
})
