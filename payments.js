// Perry payment schedule logic
// Contract signed → 40% paid on that date's pay period (see payDateFor)
// Closing → 60% paid on the closing date's pay period
//
// Commission model:
//   - Upfront (40%) is ALWAYS the full 40% of the BASE 2% commission.
//     It is never reduced by the split — you collect the whole upfront.
//   - Closing is whatever brings your total to your split % of the WHOLE deal
//     (base + dirt bonus), after the full 40% upfront you already got.
//     e.g. 70/30: you get 40% + 30% of base, and 70% of the bonus.
//   - 100% split = you keep the entire closing too.
//
// Busted deals:
//   - A bust means the upfront (40%) was already paid, then the deal fell
//     through — so the original upfront payment still happened (real money
//     you received), but a clawback of bust_percent% of BASE commission is
//     owed back. No closing payment ever occurs for a busted deal.
//   - Clawback amount = base commission (sale_price × min(rate, 2%)) ×
//     (bust_percent / 100), shown as a NEGATIVE payment so it subtracts
//     directly from Collected/Upcoming totals and month groupings.
//   - There's no dedicated bust_date field yet, so the clawback is dated
//     off closing_date if set, else contract_date, else today. Add a
//     bust_date column later if you want this to be precise rather than
//     inferred.

const BASE_RATE = 2 // % — base commission. Anything above is bonus, loads onto close.

// Pay schedule changed starting October 2026.
//   Dates BEFORE Oct 1, 2026 (old rule): paid the 7th of the NEXT month.
//   Dates ON/AFTER Oct 1, 2026 (semi-monthly):
//     1st–15th  → paid the 22nd of the SAME month
//     16th–end  → paid the 7th of the NEXT month
const SEMI_MONTHLY_START = { year: 2026, month: 10 } // 1-indexed month
const FIRST_HALF_PAY_DAY = 22
const SECOND_HALF_PAY_DAY = 7

// The plan is set by the sale's CONTRACT date, not the payment's own date:
//   Contract before Oct 1, 2026 -> old plan for every payment on that sale
//     (upfront AND closing paid the 7th of the month after their date).
//   Contract on/after Oct 1, 2026 -> semi-monthly for every payment.
// Pass contractDateStr so closing/bust payments follow the sale's plan.
export function payDateFor(dateStr, contractDateStr) {
  if (!dateStr) return null
  // Parse as local date (not UTC) to avoid the off-by-one-day bug.
  const [year, month, day] = dateStr.split('-').map(Number)
  if (!year || !month || !day) return null
  const [py, pm] = (contractDateStr || dateStr).split('-').map(Number)
  const planYear = py && pm ? py : year
  const planMonth = py && pm ? pm : month
  const oldPlan =
    planYear < SEMI_MONTHLY_START.year ||
    (planYear === SEMI_MONTHLY_START.year && planMonth < SEMI_MONTHLY_START.month)
  if (oldPlan) return new Date(year, month, SECOND_HALF_PAY_DAY)
  if (day <= 15) return new Date(year, month - 1, FIRST_HALF_PAY_DAY)
  return new Date(year, month, SECOND_HALF_PAY_DAY)
}

/**
 * Split a sale into upfront + closing payments.
 *  - upfront = 40% of the FULL base-2% commission (split does NOT reduce it)
 *  - closing = base × (split − 40%) + bonus × split (your total = split% of whole deal)
 * Returns { upfront, closing }.
 */
function splitCommission(sale) {
  const salePrice = Number(sale.sale_price || 0)
  const rate = Number(sale.commission_rate || 0)
  const splitPct = Number(sale.split || 100)
  const split = splitPct / 100
  if (salePrice <= 0 || rate <= 0) return { upfront: 0, closing: 0 }

  // Referral split (20%): your cut is your % of the TOTAL deal commission,
  // paid 100% upfront with nothing at close.
  if (splitPct <= 20) {
    const totalCommission = salePrice * (rate / 100)
    return { upfront: totalCommission * split, closing: 0 }
  }

  // Standard splits (70/80/100): full 40% upfront of base 2%, never reduced
  // by split; closing is (60% of base + full bonus) × your split share.
  const baseRate = Math.min(rate, BASE_RATE)
  const baseCommission = salePrice * (baseRate / 100)

  // Bonus = anything earned above 2% (e.g. the 0.5% on Dirt)
  const bonusRate = Math.max(0, rate - BASE_RATE)
  const bonus = salePrice * (bonusRate / 100)

  // Upfront: full 40% of base, NOT reduced by split
  const upfront = baseCommission * 0.4

  // Closing: base × (split − 40%) + bonus × split
  const closing = Math.max(0, baseCommission * (split - 0.4) + bonus * split)

  return { upfront, closing }
}

/**
 * Clawback amount owed back on a busted sale — bust_percent% of BASE
 * commission (sale_price × min(rate, 2%)), independent of split.
 */
function clawbackAmount(sale) {
  const salePrice = Number(sale.sale_price || 0)
  const rate = Number(sale.commission_rate || 0)
  const bustPercent = Number(sale.bust_percent || 0)
  if (salePrice <= 0 || rate <= 0 || bustPercent <= 0) return 0
  const baseRate = Math.min(rate, BASE_RATE)
  const baseCommission = salePrice * (baseRate / 100)
  return baseCommission * (bustPercent / 100)
}

/**
 * Clawback payment date: the pay date for the period the bust actually
 * happened (sale.bust_date). Falls back to closing_date, then
 * contract_date, then today only if bust_date wasn't recorded — those
 * fallbacks are approximate and shouldn't be relied on for real deals.
 */
function clawbackDate(sale) {
  return (
    payDateFor(sale.bust_date, sale.contract_date) ||
    payDateFor(sale.closing_date, sale.contract_date) ||
    payDateFor(sale.contract_date) ||
    new Date()
  )
}

/**
 * Returns an array of expected payments from a sale.
 */
export function paymentsFromSale(sale) {
  if (!sale || sale.status === 'cancelled') return []

  const payments = []

  // Busted deal: the upfront (if any) already happened historically — keep
  // it — but no closing ever occurs, and a negative clawback is added.
  if (sale.status === 'busted') {
    const { upfront } = splitCommission(sale)

    if (sale.contract_date && upfront > 0) {
      const payDate = payDateFor(sale.contract_date)
      if (payDate) {
        payments.push({
          date: payDate,
          amount: upfront,
          percent: 40,
          type: 'upfront',
          saleId: sale.id,
          buyerName: sale.buyer_name,
          salePrice: Number(sale.sale_price || 0),
          contractDate: sale.contract_date,
          closingDate: sale.closing_date,
          status: sale.status,
        })
      }
    }

    const clawback = clawbackAmount(sale)
    if (clawback > 0) {
      payments.push({
        date: clawbackDate(sale),
        amount: -clawback,
        percent: Number(sale.bust_percent || 0),
        type: 'bust',
        saleId: sale.id,
        buyerName: sale.buyer_name,
        salePrice: Number(sale.sale_price || 0),
        contractDate: sale.contract_date,
        closingDate: sale.closing_date,
        status: sale.status,
      })
    }

    return payments
  }

  const { upfront, closing } = splitCommission(sale)
  if (upfront <= 0 && closing <= 0) return []

  // Upfront — based on contract date (full 40% of base 2%)
  if (sale.contract_date && upfront > 0) {
    const payDate = payDateFor(sale.contract_date)
    if (payDate) {
      payments.push({
        date: payDate,
        amount: upfront,
        percent: 40,
        type: 'upfront',
        saleId: sale.id,
        buyerName: sale.buyer_name,
        salePrice: Number(sale.sale_price || 0),
        contractDate: sale.contract_date,
        closingDate: sale.closing_date,
        status: sale.status,
      })
    }
  }

  // Closing — based on closing date (60% of base + bonus, × split)
  if (sale.closing_date && closing > 0) {
    const payDate = payDateFor(sale.closing_date, sale.contract_date)
    if (payDate) {
      payments.push({
        date: payDate,
        amount: closing,
        percent: 60,
        type: 'closing',
        saleId: sale.id,
        buyerName: sale.buyer_name,
        salePrice: Number(sale.sale_price || 0),
        contractDate: sale.contract_date,
        closingDate: sale.closing_date,
        status: sale.status,
      })
    }
  }

  return payments
}

/**
 * Build full payment forecast across all sales.
 * Returns array of payments, sorted by date ascending.
 */
export function forecastPayments(sales) {
  const all = []
  sales.forEach((sale) => {
    all.push(...paymentsFromSale(sale))
  })
  all.sort((a, b) => a.date - b.date)
  return all
}

/**
 * Group payments by year-month for chart/table display.
 */
export function groupByMonth(payments) {
  const map = new Map()
  payments.forEach((p) => {
    const y = p.date.getFullYear()
    const m = p.date.getMonth()
    const key = `${y}-${m}`
    if (!map.has(key)) {
      map.set(key, {
        year: y,
        month: m,
        label: p.date.toLocaleString('en', { month: 'short', year: 'numeric' }),
        shortLabel: p.date.toLocaleString('en', { month: 'short' }),
        total: 0,
        payments: [],
      })
    }
    const bucket = map.get(key)
    bucket.total += p.amount
    bucket.payments.push(p)
  })
  return Array.from(map.values()).sort((a, b) => {
    if (a.year !== b.year) return a.year - b.year
    return a.month - b.month
  })
}

/**
 * Filter payments to a date range.
 */
export function paymentsInRange(payments, start, end) {
  return payments.filter((p) => p.date >= start && p.date <= end)
}

/**
 * Past vs future payments.
 */
export function splitPaymentsByDate(payments, asOf = new Date()) {
  const tomorrow = new Date(asOf.getFullYear(), asOf.getMonth(), asOf.getDate() + 1)
  const past = []
  const upcoming = []
  payments.forEach((p) => {
    if (p.date < tomorrow) past.push(p)
    else upcoming.push(p)
  })
  return { past, upcoming }
}