const express = require('express');
const cors = require('cors');
const https = require('https');
const path = require('path');

const app = express();
const port = 3001;

app.use(cors());

// Serve the map-engine as static files so API calls work from the same origin
app.use(express.static(path.join(__dirname, 'map-engine')));

let flightData = null;
let lastFetch = 0;
let airportsDb = {};

// Load airports JSON from public repository on startup to resolve IATA to Lat/Lon
https.get('https://raw.githubusercontent.com/mwgg/Airports/master/airports.json', (resp) => {
    let data = '';
    resp.on('data', chunk => data += chunk);
    resp.on('end', () => {
        try {
            const fullDb = JSON.parse(data);
            Object.values(fullDb).forEach(apt => {
                if(apt.iata && apt.iata !== '\\N') {
                    airportsDb[apt.iata] = { lat: apt.lat, lon: apt.lon, name: apt.name, city: apt.city };
                }
            });
            console.log(`✅ Loaded ${Object.keys(airportsDb).length} airports.`);
        } catch(e) { console.error('Error parsing airports json', e.message); }
    });
}).on("error", (err) => console.log("Error fetching airports: " + err.message));

const FR24_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
    'Accept': 'application/json',
    'Referer': 'https://www.flightradar24.com/',
    'Origin': 'https://www.flightradar24.com'
};

// Primary: FR24 feed
async function fetchFromFR24() {
    const url = 'https://data-cloud.flightradar24.com/zones/fcgi/feed.js?bounds=75,-45,-140,160&faa=1&satellite=1&mlat=1&flarm=1&adsb=1&gnd=0&air=1&vehicles=0&estimated=1&maxage=14400&gliders=0&stats=1';
    const response = await fetch(url, { headers: FR24_HEADERS });
    if (!response.ok) throw new Error(`FR24 HTTP ${response.status}`);
    const json = await response.json();
    
    const ac = [];
    let count = 0;
    for (let [_id, val] of Object.entries(json)) {
        if (count > 1500) break;
        if (!Array.isArray(val)) continue;
        
        ac.push({
            id: _id,
            callsign: (val[16] || val[13] || '').trim(),
            flightNumber: val[13] || '',
            model: val[8] || '',
            airline: val[18] || '',
            origin: val[11] || '',
            dest: val[12] || '',
            country: 'Live Flight',
            lat: val[1],
            lon: val[2],
            track: val[3],
            alt: val[4] * 0.3048,
            speed: val[5] * 0.5144
        });
        count++;
    }
    return ac;
}

// Fallback: OpenSky Network (free, no API key needed, 10 second rate limit)
async function fetchFromOpenSky() {
    const url = 'https://opensky-network.org/api/states/all';
    const response = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    if (!response.ok) throw new Error(`OpenSky HTTP ${response.status}`);
    const json = await response.json();
    
    if (!json.states || json.states.length === 0) throw new Error('OpenSky returned no states');
    
    const ac = [];
    let count = 0;
    for (const s of json.states) {
        if (count > 1500) break;
        if (!s[5] || !s[6]) continue; // skip if no lon/lat
        
        ac.push({
            id: s[0] || `os_${count}`,         // icao24
            callsign: (s[1] || '').trim(),
            flightNumber: (s[1] || '').trim(),
            model: '',
            airline: '',
            origin: s[2] || '',                  // origin_country
            dest: '',
            country: s[2] || '',
            lat: s[6],
            lon: s[5],
            track: s[10] || 0,                   // true_track
            alt: s[7] || 0,                      // baro_altitude (meters)
            speed: s[9] || 0                     // velocity (m/s)
        });
        count++;
    }
    return ac;
}

// Function to fetch and cache flights with fallback
const fetchFlights = async () => {
    try {
        console.log('🔄 Fetching flights from FR24...');
        const ac = await fetchFromFR24();
        if (ac.length > 0) {
            flightData = { ac, source: 'FR24' };
            lastFetch = Date.now();
            console.log(`✅ FR24: Cached ${ac.length} live flights at ${new Date().toLocaleTimeString()}`);
            return;
        }
    } catch (error) {
        console.warn(`⚠️ FR24 failed: ${error.message}. Trying OpenSky...`);
    }
    
    // Fallback to OpenSky
    try {
        const ac = await fetchFromOpenSky();
        if (ac.length > 0) {
            flightData = { ac, source: 'OpenSky' };
            lastFetch = Date.now();
            console.log(`✅ OpenSky: Cached ${ac.length} live flights at ${new Date().toLocaleTimeString()}`);
            return;
        }
    } catch (error) {
        console.error(`❌ OpenSky also failed: ${error.message}`);
    }
    
    if (flightData) {
        console.log('ℹ️ Using previously cached data.');
    }
};

// Start periodic fetch (every 15s)
setInterval(fetchFlights, 15000);
fetchFlights();

app.get('/api/flights', (req, res) => {
    if (flightData) {
        res.json({
            success: true,
            cachedAt: lastFetch,
            source: flightData.source,
            data: flightData
        });
    } else {
        res.status(503).json({ success: false, message: 'Data not cached yet, please wait...' });
    }
});

app.get('/api/airport/:iata', (req, res) => {
    const iata = req.params.iata.toUpperCase();
    if(airportsDb[iata]) {
        res.json({ success: true, data: airportsDb[iata] });
    } else {
        res.status(404).json({ success: false, message: 'Airport not found' });
    }
});

app.get('/api/flight-info/:callsign', async (req, res) => {
    const callsign = req.params.callsign;
    try {
        const response = await fetch(`https://api.flightradar24.com/common/v1/flight/list.json?query=${callsign}&fetchBy=flight&page=1&limit=1`, {
            headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        const json = await response.json();
        
        if (json && json.result && json.result.response && json.result.response.data && json.result.response.data.length > 0) {
            const flight = json.result.response.data[0];
            const orig = flight.airport?.origin?.name || "N/A";
            const dest = flight.airport?.destination?.name || "N/A";
            const origCoord = flight.airport?.origin?.position ? [flight.airport.origin.position.longitude, flight.airport.origin.position.latitude] : null;
            const destCoord = flight.airport?.destination?.position ? [flight.airport.destination.position.longitude, flight.airport.destination.position.latitude] : null;
            
            res.json({ success: true, origin: orig, destination: dest, origCoord, destCoord });
        } else {
            // Try to resolve from airports DB using the cached flight data
            if (flightData) {
                const matchedFlight = flightData.ac.find(f => f.callsign === callsign || f.flightNumber === callsign);
                if (matchedFlight && matchedFlight.origin && matchedFlight.dest) {
                    const origApt = airportsDb[matchedFlight.origin];
                    const destApt = airportsDb[matchedFlight.dest];
                    if (origApt && destApt) {
                        res.json({
                            success: true,
                            origin: origApt.name || matchedFlight.origin,
                            destination: destApt.name || matchedFlight.dest,
                            origCoord: [parseFloat(origApt.lon), parseFloat(origApt.lat)],
                            destCoord: [parseFloat(destApt.lon), parseFloat(destApt.lat)]
                        });
                        return;
                    }
                }
            }
            res.json({ success: false, message: 'Route data not available' });
        }
    } catch (error) {
        // Same fallback for catch block
        if (flightData) {
            const matchedFlight = flightData.ac.find(f => f.callsign === callsign || f.flightNumber === callsign);
            if (matchedFlight && matchedFlight.origin && matchedFlight.dest) {
                const origApt = airportsDb[matchedFlight.origin];
                const destApt = airportsDb[matchedFlight.dest];
                if (origApt && destApt) {
                    res.json({
                        success: true,
                        origin: origApt.name || matchedFlight.origin,
                        destination: destApt.name || matchedFlight.dest,
                        origCoord: [parseFloat(origApt.lon), parseFloat(origApt.lat)],
                        destCoord: [parseFloat(destApt.lon), parseFloat(destApt.lat)]
                    });
                    return;
                }
            }
        }
        res.json({ success: false, message: 'Route data not available' });
    }
});

// ============================================
// ADVANCED WEATHER ENDPOINTS
// ============================================

// METAR data from Aviation Weather API
app.get('/api/weather/metar/:icao', async (req, res) => {
    const icao = req.params.icao.toUpperCase();
    try {
        const response = await fetch(`https://aviationweather.gov/api/data/metar?ids=${icao}&format=json`);
        const data = await response.json();
        if (data && data.length > 0) {
            res.json({ success: true, data: data[0] });
        } else {
            res.status(404).json({ success: false, message: 'METAR not found' });
        }
    } catch (error) {
        console.error('METAR fetch error:', error.message);
        res.status(500).json({ success: false, message: 'Failed to fetch METAR' });
    }
});

// SIGMET/AIRMET data
app.get('/api/weather/sigmet', async (req, res) => {
    try {
        const response = await fetch('https://aviationweather.gov/api/data/sigmet?format=json');
        const data = await response.json();
        res.json({ success: true, data: data || [] });
    } catch (error) {
        console.error('SIGMET fetch error:', error.message);
        res.status(500).json({ success: false, message: 'Failed to fetch SIGMET' });
    }
});

// Lightning data from Blitzortung
app.get('/api/weather/lightning', async (req, res) => {
    try {
        // Note: Real lightning data requires API key
        res.json({ 
            success: true, 
            message: 'Lightning data requires API key',
            providers: ['Blitzortung', 'LightningMaps', 'WeatherAPI'],
            data: []
        });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Lightning service unavailable' });
    }
});

// Global METAR stations
app.get('/api/weather/metar-stations', async (req, res) => {
    try {
        const response = await fetch('https://aviationweather.gov/api/data/stationinfo?format=json');
        const data = await response.json();
        res.json({ success: true, data: data || [] });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Failed to fetch stations' });
    }
});

app.listen(port, () => {
    console.log(`🚀 NOW flight server running on http://localhost:${port}`);
    console.log(`📡 Weather endpoints added:`);
    console.log(`   • /api/weather/metar/:icao - METAR data`);
    console.log(`   • /api/weather/sigmet - SIGMET/AIRMET`);
    console.log(`   • /api/weather/lightning - Lightning data`);
    console.log(`   • /api/weather/metar-stations - METAR stations`);
});
