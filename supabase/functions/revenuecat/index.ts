export {}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-dashboard-key',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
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
    const apiKey = Deno.env.get('REVENUECAT_API_KEY')
    const projectId = Deno.env.get('REVENUECAT_PROJECT_ID')

    if (!apiKey || !projectId) {
      throw new Error('Missing REVENUECAT_API_KEY or REVENUECAT_PROJECT_ID')
    }

    const url = new URL(req.url)
    const debug = url.searchParams.get('debug') === '1'

    const response = await fetch(
      `https://api.revenuecat.com/v2/projects/${projectId}/charts/non-subscription_purchases`,
      {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
      },
    )

    if (!response.ok) {
      const body = await response.text()
      throw new Error(`RevenueCat API error (${response.status}): ${body}`)
    }

    const data = await response.json() as { summary?: { total?: Record<string, number> } }
    const totalPurchases = data.summary?.total?.['Non-subscription Purchases'] ?? null

    // Revenue chart (requesting EUR via currency param). Failure here must not break the purchase count.
    let totalRevenue: number | null = null
    let revenueRaw: unknown = null
    try {
      const revRes = await fetch(
        `https://api.revenuecat.com/v2/projects/${projectId}/charts/revenue?currency=EUR`,
        { headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' } },
      )
      if (revRes.ok) {
        const rev = await revRes.json() as { summary?: { total?: Record<string, number> } }
        revenueRaw = rev.summary
        const totals = rev.summary?.total ?? {}
        const key = Object.keys(totals).find((k) => /revenue/i.test(k)) ?? Object.keys(totals)[0]
        totalRevenue = key !== undefined && typeof totals[key] === 'number' ? totals[key] : null
      } else {
        revenueRaw = { status: revRes.status, body: await revRes.text() }
      }
    } catch (e) {
      revenueRaw = { error: String(e) }
    }

    return new Response(
      JSON.stringify({ rcTotalPurchases: totalPurchases, rcTotalRevenue: totalRevenue, ...(debug ? { revenueRaw } : {}) }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    )
  } catch (error) {
    return new Response(
      JSON.stringify({ error: error instanceof Error ? error.message : 'Internal Server Error' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    )
  }
})
