process.env.TZ = process.env.TZ || 'Asia/Kolkata';

const express = require('express');
const cors = require('cors');
const compression = require('compression');
const path = require('path');
require('dotenv').config({ path: __dirname + '/.env' });

const authRoutes = require('./routes/auth');
const companyRoutes = require('./routes/company');
const commonRoutes = require('./routes/commonRoutes');
const visitorRoutes = require('./routes/visitor');
const networkRoutes = require('./routes/network');
const smartSearchRoutes = require('./routes/smartSearch');
const offlineDataRoutes = require('./routes/offlineData');
const requestTiming = require('./middleware/requestTiming');

// require('./jobs/duplicateCheckJob');
// Allow local route checks and staged event setup without starting background imports.
if (process.env.DISABLE_BACKGROUND_SYNCS !== '1') {
  require('./jobs/postShowSyncJob');
  require('./jobs/visitorRegSyncJob');
  require('./jobs/fintechDelegateSyncJob');
} else {
  console.log('Background imports disabled for this server process.');
}

const app = express();

app.use(compression());
app.use(cors());
app.use(express.json());
app.use(requestTiming({ slowMs: 500 }));

app.use('/api/auth', authRoutes);
app.use('/api/companies', companyRoutes);
app.use('/api', commonRoutes);
app.use('/api/visitor', visitorRoutes);
app.use('/api/network', networkRoutes);
app.use('/api/search', smartSearchRoutes);
app.use('/api/offlineData', offlineDataRoutes);

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API route not found' });
});

app.use(express.static(
  path.join(__dirname, '../frontend/build')
));

app.use((req, res) => {
  res.sendFile(
    path.join(__dirname, '../frontend/build/index.html')
  );
});

const PORT = 5010;
app.listen(PORT, '0.0.0.0', () =>
  console.log(`Server running on port ${PORT}`)
);
