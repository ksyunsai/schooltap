package kr.schooltap.parent;

import java.util.Locale;

final class GuardianInvitation {
    private GuardianInvitation() {}

    /** Return a grouped short code or the original case-sensitive legacy invitation. */
    static String normalize(String input) {
        if (input == null) return null;
        String value = input.trim();
        if (value.matches("[A-Za-z0-9_-]{43}")) return value;
        String symbols = value.replaceAll("[\\s-]", "");
        if (!symbols.matches("(?i)[A-HJKMNP-Z2-9]{8}")) return null;
        symbols = symbols.toUpperCase(Locale.ROOT);
        return symbols.substring(0, 4) + "-" + symbols.substring(4);
    }
}
