"""Tests for phone_numbers.py. Run from the repository root: python3 -m unittest discover tests/phone"""

from __future__ import annotations

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "scripts", "phone"))

import phone_numbers  # noqa: E402

OWNER = "+48500100200"
STRANGER = "+48600300400"


class PhoneNumbersTest(unittest.TestCase):
    def test_variants_three_spellings(self):
        self.assertEqual(
            phone_numbers.variants("+48 500-100-200"),
            ["+48500100200", "48500100200", "500100200"],
        )

    def test_variants_bad_format_without_value_in_error(self):
        with self.assertRaises(ValueError) as cm:
            phone_numbers.variants("12345")
        self.assertNotIn("12345", str(cm.exception))

    def test_is_owner_matches_all_spellings(self):
        for number in ["+48500100200", "48500100200", "500100200", "+48 500 100 200"]:
            with self.subTest(number=number):
                self.assertTrue(phone_numbers.is_owner(number, OWNER))

    def test_is_owner_stranger(self):
        self.assertFalse(phone_numbers.is_owner(STRANGER, OWNER))

    def test_is_owner_empty_and_hidden(self):
        for number in [None, "", "Anonymous", "anonymous"]:
            with self.subTest(number=number):
                self.assertFalse(phone_numbers.is_owner(number, OWNER))

    def test_is_owner_bad_configuration_raises(self):
        with self.assertRaises(ValueError):
            phone_numbers.is_owner(OWNER, "zly")

    def test_german_number_matches_only_itself(self):
        # Same nine digits as the owner, other country code: must not match the Polish owner.
        german = "+49500100200"
        self.assertTrue(phone_numbers.is_owner("+49 500 100 200", german))
        self.assertTrue(phone_numbers.is_owner(german, german))
        self.assertFalse(phone_numbers.is_owner(german, OWNER))
        self.assertFalse(phone_numbers.is_owner(german, "500100200"))
        self.assertFalse(phone_numbers.is_owner(OWNER, german))
        self.assertEqual(phone_numbers.variants(german), [german])

    def test_full_e164_compares_exactly(self):
        self.assertFalse(phone_numbers.is_owner("+49500100201", "+49500100200"))
        self.assertFalse(phone_numbers.is_owner("+4950010020", "+49500100200"))

    def test_polish_full_number_with_wrong_length_is_rejected(self):
        with self.assertRaises(ValueError):
            phone_numbers.variants("+4850010020")

    def test_non_polish_number_without_plus_is_rejected(self):
        with self.assertRaises(ValueError):
            phone_numbers.variants("49500100200")


if __name__ == "__main__":
    unittest.main()
