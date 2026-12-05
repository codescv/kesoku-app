package dev.kesoku.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import org.junit.Test;

public class FeedbackEmailIntentBuilderTest {

    @Test
    public void planOrdersDirectSelectorAndChooserWithoutMixingTypeAndSelector() {
        List<FeedbackEmailIntentBuilder.SendTarget> targets = Arrays.asList(
            new FeedbackEmailIntentBuilder.SendTarget("com.google.android.gm", "ComposeActivityGmail", "image/png"),
            new FeedbackEmailIntentBuilder.SendTarget("com.example.mail", null, "image/*")
        );
        List<FeedbackEmailIntentBuilder.Spec> specs = FeedbackEmailIntentBuilder.plan(
            targets,
            "agent@example.com",
            "image/png"
        );
        assertEquals(4, specs.size());

        assertEquals(FeedbackEmailIntentBuilder.Strategy.DIRECT_PACKAGE, specs.get(0).strategy);
        assertEquals("com.google.android.gm", specs.get(0).packageName);
        assertEquals("ComposeActivityGmail", specs.get(0).className);
        assertTrue(specs.get(0).hasType());
        assertFalse(specs.get(0).hasSelector());
        assertEquals("email", specs.get(0).mode());

        assertEquals(FeedbackEmailIntentBuilder.Strategy.MAILTO_SELECTOR, specs.get(2).strategy);
        assertFalse(specs.get(2).hasType());
        assertTrue(specs.get(2).hasSelector());
        assertEquals("mailto:agent@example.com", specs.get(2).selectorMailto);

        assertEquals(FeedbackEmailIntentBuilder.Strategy.CHOOSER, specs.get(3).strategy);
        assertEquals("image/png", specs.get(3).type);
        assertFalse(specs.get(3).hasSelector());
        assertEquals("chooser", specs.get(3).mode());
    }

    @Test
    public void orderEmailPackagesSkipsSystemResolversAndSelfAndPrefersDefaultThenGmail() {
        List<String> ordered = FeedbackEmailIntentBuilder.orderEmailPackages(
            "com.example.defaultmail",
            "com.example.defaultmail.Compose",
            Arrays.asList(
                "com.android.intentresolver",
                "dev.kesoku.app",
                "com.other.mail",
                "com.google.android.gm",
                "com.example.defaultmail"
            ),
            "dev.kesoku.app"
        );
        assertEquals(
            Arrays.asList("com.example.defaultmail", "com.google.android.gm", "com.other.mail"),
            ordered
        );
    }

    @Test
    public void sanitizeAndValidationRejectControlCharsAndMalformedEmails() {
        assertTrue(FeedbackEmailIntentBuilder.isValidEmail("user+tag@example.com"));
        assertFalse(FeedbackEmailIntentBuilder.isValidEmail(""));
        assertFalse(FeedbackEmailIntentBuilder.isValidEmail("bad\n@example.com"));
        assertFalse(FeedbackEmailIntentBuilder.isValidEmail("User <bad@example.com>"));
        assertEquals("Line1 Line2", FeedbackEmailIntentBuilder.sanitizeSingleLine("Line1\r\nLine2\u0000"));
        assertNull(FeedbackEmailIntentBuilder.selectorSpec("a@b.com").type);
        assertEquals(
            Arrays.asList("image/webp", "image/*", "*/*", "message/rfc822"),
            FeedbackEmailIntentBuilder.sendTypeCandidates("IMAGE/WEBP")
        );
        assertEquals(
            "image/*",
            FeedbackEmailIntentBuilder.normalizeMime("application/octet-stream")
        );
        assertEquals(
            "screenshot.jpg",
            KesokuFeedbackPlugin.sanitizeFeedbackFileName("../../screenshot", "image/jpeg")
        );
        assertEquals(
            "feedback_image.png",
            KesokuFeedbackPlugin.sanitizeFeedbackFileName("...", "image/png")
        );
        assertTrue(
            FeedbackEmailIntentBuilder.plan(Collections.emptyList(), "a+vibe@example.com", null)
                .get(0)
                .selectorMailto
                .contains("+")
        );
    }
}
