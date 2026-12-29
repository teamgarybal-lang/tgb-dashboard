'use strict';

// How a scanned home is recognised as a new build. Edit this list.
// A match on any signal flags the row excluded. The row stays in the database.

const NEW_BUILD = {
  // Phrases in the listing teaser, brief, description, or price line.
  keywords: [
    'brand new',
    'brand-new',
    'new build',
    'new home',
    'new homes',
    'newly built',
    'new construction',
    'off the plan',
    'off-the-plan',
    'off the plans',
    'off plans',
    'house and land',
    'house & land',
    'house and land package',
    'land and house',
    'turnkey',
    'under construction',
    'ccc issued',
    'builders warranty',
    "builder's warranty",
    'master build guarantee',
    '10-year master build',
    '10 year master build',
  ],
  // OneRoof category or listing type, matched as a whole phrase.
  propertyTypes: [
    'new build',
    'new construction',
    'new home',
    'new homes',
    'house and land',
    'house & land',
  ],
  // Office or agency names that are builders or developers, not real estate brands.
  builders: [
    'fletcher living',
    'classic builders',
    'golden homes',
    'gj gardner',
    'g j gardner',
    'signature homes',
    'jennian',
    'generation homes',
    'milestone homes',
    'universal homes',
    'mike greer',
    'stonewood homes',
    'david reid homes',
    'platinum homes',
    'wolfbrook',
    'williams corporation',
    'ockham',
  ],
  // Extra office-name words. "Homes" alone is not enough.
  officeWords: [
    'builders',
    'builder',
    'developments',
    'developer',
    'construction',
  ],
  // A build year in the current Auckland year, or this many years before it.
  recentYears: 2,
};

module.exports = { NEW_BUILD };
