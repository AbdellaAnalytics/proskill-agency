-- ============================================================================
-- ProSkill — بيع الواتساب في «Store sales waiting»
-- شغّله في Supabase بتاع **نظام الإدارة** (jsemibrimkacjbbsdozm)، مش المتجر.
--
-- بيضيف 6 خانات فاضية لجدول store_sale_inbox بس. مفيش أي تعديل في
-- proskill_workspace ولا في البيعات الموجودة، والصلاحيات زي ما هي.
-- آمن للتشغيل أكتر من مرة.
-- ============================================================================
alter table public.store_sale_inbox
  add column if not exists source        text not null default 'store',
  add column if not exists price_egp     numeric(12,2),
  add column if not exists cost_egp      numeric(12,2),
  add column if not exists period_months integer,
  add column if not exists sold_on       date,
  add column if not exists note          text;

notify pgrst, 'reload schema';

-- التحقق: لازم يرجّع 6
select count(*) as new_columns
from information_schema.columns
where table_schema = 'public' and table_name = 'store_sale_inbox'
  and column_name in ('source','price_egp','cost_egp','period_months','sold_on','note');
