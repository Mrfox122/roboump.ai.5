import { Resend } from 'resend';

export async function handler(event) {
    if (event.httpMethod !== 'POST') {
        return { statusCode: 405, body: 'Method Not Allowed' };
    }

    try {
        const { name, email, message, token } = JSON.parse(event.body);

        if (!process.env.RECAPTCHA_SECRET_KEY || !process.env.RESEND_API_KEY || !process.env.CONTACT_EMAIL) {
            console.error("Missing required contact env vars:", {
                hasRecaptcha: Boolean(process.env.RECAPTCHA_SECRET_KEY),
                hasResend: Boolean(process.env.RESEND_API_KEY),
                hasContactEmail: Boolean(process.env.CONTACT_EMAIL)
            });
            return { statusCode: 500, body: JSON.stringify({ message: "Contact service is not fully configured." }) };
        }

        // 1. Verify the reCAPTCHA token with Google (native Node 20 fetch)
        const recaptchaResponse = await fetch(`https://www.google.com/recaptcha/api/siteverify`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: `secret=${encodeURIComponent(process.env.RECAPTCHA_SECRET_KEY)}&response=${encodeURIComponent(token || '')}`
        });
        const recaptchaData = await recaptchaResponse.json();

        // 2. Check if verification was successful and the score is high enough
        if (!recaptchaData.success || recaptchaData.score < 0.5) {
            console.log("reCAPTCHA verification failed:", recaptchaData['error-codes'], "score:", recaptchaData.score);
            return { statusCode: 400, body: JSON.stringify({ message: 'reCAPTCHA verification failed. Please try again.' }) };
        }

        // 3. Send the email and properly check Resend's { data, error } response
        const resend = new Resend(process.env.RESEND_API_KEY);
        const { data, error } = await resend.emails.send({
            from: 'RoboUmp AI Contact <contact@roboump.app>',
            to: process.env.CONTACT_EMAIL,
            subject: `New Message from ${name} via RoboUmp AI`,
            replyTo: email,
            html: `<p><strong>Name:</strong> ${name}</p><p><strong>Email:</strong> ${email}</p><hr><p>${String(message || '').replace(/\n/g, '<br>')}</p>`,
        });

        if (error) {
            console.error("Resend API error:", error);
            return {
                statusCode: 502,
                body: JSON.stringify({ message: "Email provider rejected the message.", detail: error.message || String(error) })
            };
        }

        console.log("Contact email sent via Resend, id:", data?.id);
        return { statusCode: 200, body: JSON.stringify({ message: "Your message has been sent successfully!" }) };

    } catch (error) {
        console.error("Error:", error);
        return { statusCode: 500, body: JSON.stringify({ message: "Sorry, there was an error." }) };
    }
}