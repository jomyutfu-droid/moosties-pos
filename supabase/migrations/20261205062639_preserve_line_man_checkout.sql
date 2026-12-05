-- LINE MAN checkout validates the staff PIN, branch, prices and receipt before writing.
-- Give the existing checkout transaction access to the now-private order tables.
alter function public.submit_line_man_order(text,jsonb) security definer;
