package Orchize::Slug;

use strict;
use warnings;
use Exporter 'import';

our @EXPORT_OK = qw(slugify);

sub slugify {
    my ($value) = @_;
    $value = lc($value // '');
    $value =~ s/\s+/-/g;
    return $value;
}

1;
