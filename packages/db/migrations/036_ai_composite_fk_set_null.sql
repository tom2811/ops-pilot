-- Fix composite (tenant_id, nullable_col) foreign keys in ai.* schema so ON DELETE SET NULL
-- only nulls the nullable column and preserves tenant_id NOT NULL (PostgreSQL 15+ column list syntax).

do $$
declare
  rec record;
  cols text[];
  nullable_col text;
  ref_table text;
  ref_cols text[];
begin
  for rec in
    select
      c.conname,
      n.nspname as schema_name,
      t.relname as table_name,
      pg_get_constraintdef(c.oid) as def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
    join pg_namespace n on n.oid = t.relnamespace
    where n.nspname = 'ai'
      and c.contype = 'f'
      and c.confdeltype = 'n'
      and array_length(c.conkey, 1) = 2
      and pg_get_constraintdef(c.oid) !~ 'ON DELETE SET NULL \('
  loop
    -- Extract column names from: FOREIGN KEY (tenant_id, col) REFERENCES schema.ref(tenant_id, ref_col) ON DELETE SET NULL
    select array_agg(a.attname order by u.ord)
      into cols
      from pg_constraint c
      join unnest(c.conkey) with ordinality as u(attnum, ord) on true
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = u.attnum
     where c.conname = rec.conname
       and c.conrelid = format('%I.%I', rec.schema_name, rec.table_name)::regclass;

    nullable_col := cols[2];
    if cols[1] = 'tenant_id' and nullable_col is not null then
      select
        format('%I.%I', rn.nspname, rt.relname),
        array_agg(ra.attname order by ru.ord)
        into ref_table, ref_cols
        from pg_constraint c
        join pg_class rt on rt.oid = c.confrelid
        join pg_namespace rn on rn.oid = rt.relnamespace
        join unnest(c.confkey) with ordinality as ru(attnum, ord) on true
        join pg_attribute ra on ra.attrelid = c.confrelid and ra.attnum = ru.attnum
       where c.conname = rec.conname
         and c.conrelid = format('%I.%I', rec.schema_name, rec.table_name)::regclass
       group by rn.nspname, rt.relname;

      execute format(
        'alter table %I.%I drop constraint %I',
        rec.schema_name,
        rec.table_name,
        rec.conname
      );
      execute format(
        'alter table %I.%I add constraint %I foreign key (%I, %I) references %s (%I, %I) on delete set null (%I)',
        rec.schema_name,
        rec.table_name,
        rec.conname,
        cols[1],
        nullable_col,
        ref_table,
        ref_cols[1],
        ref_cols[2],
        nullable_col
      );
    end if;
  end loop;
end $$;
