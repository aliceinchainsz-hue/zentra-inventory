-- One operation can affect several variants. Preserve every incident separately.
ALTER TABLE stock_issues DROP CONSTRAINT stock_issues_reference_kind_key;
CREATE UNIQUE INDEX stock_issues_reference_kind_variant_key ON stock_issues
 (reference, kind, (coalesce(variant_id, '00000000-0000-0000-0000-000000000000'::uuid)));

-- Older multi-line late payments may have suspended a variant without its own issue.
-- Reconstruct only incidents evidenced by the stored paid-shortfall sale and line.
INSERT INTO stock_issues(id,variant_id,reference,kind,detail)
 SELECT gen_random_uuid(),l.variant_id,s.id::text,'paid_stock_shortfall',
 'Önceki çok satırlı test satışındaki stok açığı. Her varyant ayrı uzlaştırılmalıdır.'
 FROM sales s JOIN sale_lines l ON l.sale_id=s.id
 JOIN inventory_balances b ON b.variant_id=l.variant_id
 WHERE s.channel='website' AND s.status='needs_review' AND l.applied_quantity>0 AND b.suspended
 AND EXISTS(SELECT 1 FROM stock_issues i WHERE i.reference=s.id::text AND i.kind='paid_stock_shortfall')
 ON CONFLICT DO NOTHING;

-- Unknown legacy suspensions stay closed and become visible to the operator.
INSERT INTO stock_issues(id,variant_id,reference,kind,detail)
 SELECT gen_random_uuid(),b.variant_id,'legacy-suspension:'||b.variant_id::text,'legacy_suspension_review',
 'Önceki kayıtta satış askıya alınmış, açık sorun kaydı bulunamadı. Stok ve dış sipariş geçmişi incelenmeden satış açılamaz.'
 FROM inventory_balances b WHERE b.suspended
 AND NOT EXISTS(SELECT 1 FROM stock_issues i WHERE i.variant_id=b.variant_id AND i.resolved_at IS NULL);
