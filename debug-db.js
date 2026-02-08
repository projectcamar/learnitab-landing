
const { MongoClient } = require('mongodb');

async function debug() {
    const uri = "mongodb+srv://rioandika29:rioandika29@learnitab.p68a0.mongodb.net/?retryWrites=true&w=majority&appName=learnitab";
    const client = new MongoClient(uri);

    try {
        await client.connect();
        console.log('Connected!');
        const admin = client.db().admin();
        const dbs = await admin.listDatabases();
        console.log('Databases:', dbs.databases.map(d => d.name));

        for (const dbInfo of dbs.databases) {
            const db = client.db(dbInfo.name);
            const cols = await db.listCollections().toArray();
            console.log(`DB [${dbInfo.name}] Collections:`, cols.map(c => c.name));

            const mentorCol = cols.find(c => c.name === 'mentors');
            if (mentorCol) {
                const count = await db.collection('mentors').countDocuments();
                console.log(`>>> Found mentors in ${dbInfo.name}: ${count} docs`);
            }
        }
    } catch (err) {
        console.error('Error:', err.message);
    } finally {
        await client.close();
    }
}

debug();
