'use strict';
// Windows: run by Electron, which opens no console window, to start the server and end (the Startup shortcut, see
// scripts/install.ps1).
const { app } = require('electron');
const { launchServer } = require('./server-launch');

launchServer();
app.exit(0);
