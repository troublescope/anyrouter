-- Built-in accounts keep their adapter identity. Custom prefixes stay in custom_config.
ALTER TABLE provider_accounts ADD COLUMN model_prefix TEXT;
