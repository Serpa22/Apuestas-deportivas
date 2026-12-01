-- EdgeLab · tareas programadas (pg_cron → pg_net → Edge Function `edgelab`)
insert into private.config values ('fn_url', 'https://mkjthfjzaojmloboyehx.supabase.co/functions/v1/edgelab')
  on conflict (key) do update set value = excluded.value;

select cron.schedule('edgelab-collect',  '5 */6 * * *',       $$select private.call_edge('collect')$$);   -- calendario y cuotas cada 6 h
select cron.schedule('edgelab-news',     '*/30 * * * *',      $$select private.call_edge('news')$$);      -- noticias y grupos cada 30 min
select cron.schedule('edgelab-analyze',  '7,22,37,52 * * * *', $$select private.call_edge('analyze')$$);  -- análisis: preliminar (72 h), completo (24 h) y final (2 h)
select cron.schedule('edgelab-settle',   '12,42 * * * *',     $$select private.call_edge('settle')$$);    -- resultados, liquidación, Elo y calibración
select cron.schedule('edgelab-backtest', '30 4 * * 1',        $$select private.call_edge('backtest')$$);  -- backtest semanal con el histórico actualizado
