
Set POSTGRES_URL to your PostgreSQL connection URL. The storage creates its tables in the public schema; the database user needs permission to create tables there. Set schema or namespace in PostgresqlStorage to keep them apart from your own. The application closes the pool after disposing its Controller.
