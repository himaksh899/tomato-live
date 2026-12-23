'use strict';
const express = require('express');
const swaggerUi = require('swagger-ui-express');
const YAML = require('yamljs');
const path = require('path');

const router = express.Router();
const spec = YAML.load(path.join(__dirname, '..', '..', 'openapi.yaml'));

router.get('/openapi.json', (req, res) => res.json(spec));
router.use('/', swaggerUi.serve, swaggerUi.setup(spec));

module.exports = { docsRouter: router, spec };
