module.exports = {
  prefixes: (process.env.INTERAKT_TEMPLATE_PREFIXES || 'crm')
    .split(',').map((p) => p.trim().toLowerCase()).filter(Boolean),
};
