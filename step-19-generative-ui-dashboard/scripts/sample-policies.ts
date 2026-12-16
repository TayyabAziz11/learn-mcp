// Two canned sales-policy sets for npm run embed (step 8 build prompt 4).
// Company "a" and company "b" differ on purpose — "b" caps discounts at
// 8%, well below "a"'s 15% — so the cross-tenant test and the retrieval
// eval can both check that a search never returns the other company's
// numbers, and that "what's the biggest discount I can give" gets a
// different right answer depending on which company is asking.
export interface PolicySet {
  [documentId: string]: string;
}

export const POLICY_SETS: Record<"a" | "b", PolicySet> = {
  a: {
    "discounts.md": `1. Sales staff may approve a discount of up to 15% on any order without manager sign-off.
2. A discount between 15% and 25% needs sign-off from a sales manager, recorded as a note on the order.
3. No discount may exceed 25% under any circumstance; a bigger reduction needs a new quote approved by finance.
4. Discounts stack with neither coupons nor loyalty credit — only one reduction applies per order.
5. Discounts on clearance-tagged products are capped at 10%, regardless of the limits above.`,
    "returns.md": `1. A customer may return an unopened product within 30 days of the order date for a full refund.
2. An opened but unused product may be returned within 14 days for a 90% refund; the remaining 10% covers restocking.
3. Perishable and made-to-order products cannot be returned once the order has shipped.
4. A damaged-on-arrival product is replaced at no cost and with no time limit, once the damage is confirmed by photo.
5. Refunds are issued to the original payment method only; cash refunds are not offered.`,
    "credit-terms.md": `1. New customers start on a cash-on-delivery basis for their first three orders.
2. After three on-time orders, a customer may apply for net-30 payment terms.
3. Net-30 credit is capped at $10,000 of outstanding balance per customer.
4. An invoice unpaid after 45 days suspends net-30 terms until the balance is cleared.
5. Credit limits above $10,000 require a signed credit agreement reviewed by finance.`,
  },
  b: {
    "discounts.md": `1. Sales staff may approve a discount of up to 8% on any order without manager sign-off.
2. A discount between 8% and 15% needs sign-off from a sales manager, recorded as a note on the order.
3. No discount may exceed 15% under any circumstance; a bigger reduction needs a new quote approved by finance.
4. Discounts stack with neither coupons nor loyalty credit — only one reduction applies per order.
5. Discounts on clearance-tagged products are capped at 5%, regardless of the limits above.`,
    "returns.md": `1. A customer may return an unopened product within 21 days of the order date for a full refund.
2. An opened but unused product may be returned within 7 days for an 85% refund; the remaining 15% covers restocking.
3. Perishable and made-to-order products cannot be returned once the order has shipped.
4. A damaged-on-arrival product is replaced at no cost and with no time limit, once the damage is confirmed by photo.
5. Refunds are issued to the original payment method only; cash refunds are not offered.`,
    "credit-terms.md": `1. New customers start on a cash-on-delivery basis for their first five orders.
2. After five on-time orders, a customer may apply for net-15 payment terms.
3. Net-15 credit is capped at $5,000 of outstanding balance per customer.
4. An invoice unpaid after 20 days suspends net-15 terms until the balance is cleared.
5. Credit limits above $5,000 require a signed credit agreement reviewed by finance.`,
  },
};
