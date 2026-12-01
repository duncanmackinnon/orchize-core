use strict;
use warnings;
use Test::More;
use lib 'lib';
use Orchize::Slug qw(slugify);

is(slugify('Orchize AI'), 'orchize-ai', 'lowercases and joins words');
is(slugify('  Cost---Optimizer  '), 'cost-optimizer', 'trims and collapses separators');
is(slugify('Model / Fusion + Router'), 'model-fusion-router', 'normalizes punctuation');
is(slugify('Already-clean'), 'already-clean', 'preserves a clean slug');
is(slugify(undef), '', 'handles an undefined value');

done_testing;
