-- Las funciones de trigger no deben ser invocables por la API
revoke execute on function public.bets_after(), public.bets_before() from public, anon, authenticated;
alter table public.settings alter column market_shrink set default 0.85;
