const { startServer } = require('./src/web/server');

startServer().catch((error) => {
    console.error('[FATAL] Web server gagal dijalankan:', error.message);
    process.exit(1);
});
