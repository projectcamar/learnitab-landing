
async function testAI() {
    try {
        const response = await fetch('http://localhost:3000/api/ai-jobs', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                message: "Saya butuh mentor untuk belajar React dan info lowongan kerja",
                conversationHistory: []
            })
        });

        if (!response.ok) {
            const text = await response.text();
            console.error('Response Error:', response.status, text);
            return;
        }

        const data = await response.json();
        console.log('AI Response (JSON):');
        console.log(JSON.stringify(data, null, 2));
    } catch (err) {
        console.error('Test Failed:', err.message);
    }
}

testAI();
